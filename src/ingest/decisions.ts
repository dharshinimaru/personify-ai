/**
 * Turns parsed Claude Code transcript turns into Decision records. Pure: no LLM, no I/O.
 *
 * Privacy: raw turn text is only inspected in memory. Every free-text field that lands in a
 * Decision (options, proposed, chosen) goes through redactSummary: short, single-line,
 * secrets/paths/code stripped. Raw prompts and code are never stored.
 */
import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { Decision, DecisionType, Signal } from "../shared/schema.js";
import type { ParsedTurn as Turn } from "./claudeTranscripts.js";
import { REWRITTEN, rewriteCategory, rewrittenPath } from "./rewrites.js";

// ─── Redaction ────────────────────────────────────────────────────────

const SENSITIVE_FILE = /^\.env|credential|secret|\.pem$|\.key$|id_rsa|id_ed25519|\.npmrc$|\.netrc$|auth/i;

/**
 * Short, single-line, redacted summary. Replaces code blocks, credentialed URLs, emails,
 * API-key-like strings, long hex/base64-ish tokens; reduces absolute paths to basenames.
 */
export function redactSummary(text: string, max = 80): string {
  let s = String(text ?? "");
  s = s.replace(/```[\s\S]*?(```|$)/g, " [code] ");
  s = s.replace(/\bhttps?:\/\/[^\s)>\]"']+/gi, (u) => {
    const rest = u.replace(/^https?:\/\//i, "");
    const authority = rest.split(/[/?#]/)[0] ?? "";
    return authority.includes("@") ? "[url]" : authority;
  });
  s = s.replace(/\b(password|passwd|secret|token|api[_-]?key|auth)\s*[:=]\s*\S+/gi, "$1=[redacted]");
  s = s.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[email]");
  s = s.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, "[key]");
  s = s.replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat|xox[abprs]|AKIA|AIza)[A-Za-z0-9_-]{8,}/g, "[key]");
  // absolute paths (posix, ~, windows drive) -> basename
  s = s.replace(/(?<![\w/:.])(?:~|[A-Za-z]:)?[\\/](?:[\w.@+-]+[\\/])+[\w.@+-]*/g, (p) => {
    const b = basename(p.replace(/\\/g, "/"));
    return SENSITIVE_FILE.test(b) ? "[file]" : b;
  });
  s = s.replace(/\b[0-9a-f]{20,}\b/gi, "[token]");
  s = s.replace(/\b[A-Za-z0-9+/_=-]{32,}\b/g, "[token]");
  s = s.replace(/\s+/g, " ").trim();
  if (max > 0 && s.length > max) s = s.slice(0, Math.max(0, max - 1)).trimEnd() + "…";
  return s;
}

// ─── Small helpers ────────────────────────────────────────────────────

const stripCode = (t: string): string => t.replace(/```[\s\S]*?(```|$)/g, " [code] ");

const words = (t: string): string[] => t.split(/\s+/).filter(Boolean);

const sha1 = (s: string): string => createHash("sha1").update(s).digest("hex");

function firstSentence(raw: string): string {
  const t = stripCode(raw).trim();
  const first = t.split(/\n|(?<=[.!?])\s+/)[0] ?? "";
  return first.length > 0 ? first : t;
}

function isAskTool(name: string): boolean {
  return name === "AskUserQuestion";
}

// ─── Assistant blocks ─────────────────────────────────────────────────

/** Consecutive assistant turns merged (Claude Code writes one line per content block). */
interface Block {
  text: string;
  toolUses: Turn["toolUses"];
}

const QUESTION_PHRASES =
  /\b(should i|shall i|do you want|would you like|want me to|which (one|option|approach|way|of|do|would|should)|do you prefer|would you prefer|let me know (if|which|whether))\b/i;

function tailOf(text: string): string {
  return stripCode(text).trim().slice(-600);
}

function lastParagraph(tail: string): string {
  const paras = tail.split(/\n\s*\n/).filter((p) => p.trim().length > 0);
  return paras[paras.length - 1] ?? tail;
}

export function looksLikeQuestion(text: string): boolean {
  const tail = tailOf(text);
  if (!tail) return false;
  if (/\?[\s*_`"')\]]*$/.test(tail)) return true;
  if (QUESTION_PHRASES.test(tail)) return true;
  const para = lastParagraph(tail);
  return para.includes("?") && /\bor\b/i.test(para);
}

function isQuestionBlock(b: Block): boolean {
  if (b.toolUses.some((t) => isAskTool(t.name))) return true;
  if (b.toolUses.length > 0) return false;
  return looksLikeQuestion(b.text);
}

export interface AskInfo {
  question: string; // raw, in-memory only
  options: string[];
  proposed?: string;
}

function cleanLabel(raw: string, max = 40): string {
  return redactSummary(raw.replace(/[*_`]/g, ""), max);
}

function askInfoFromTool(input: unknown): AskInfo | undefined {
  if (!input || typeof input !== "object") return undefined;
  const qs = (input as Record<string, unknown>).questions;
  if (!Array.isArray(qs) || qs.length === 0) return undefined;
  const q = qs[0];
  if (!q || typeof q !== "object") return undefined;
  const rec = q as Record<string, unknown>;
  const question = typeof rec.question === "string" ? rec.question : "";
  const options: string[] = [];
  let proposed: string | undefined;
  if (Array.isArray(rec.options)) {
    for (const o of rec.options) {
      let label = "";
      if (typeof o === "string") label = o;
      else if (o && typeof o === "object") {
        const l = (o as Record<string, unknown>).label;
        if (typeof l === "string") label = l;
      }
      if (!label) continue;
      const recommended = /\(recommended\)/i.test(label);
      const clean = cleanLabel(label.replace(/\(recommended\)/i, ""));
      if (!clean) continue;
      options.push(clean);
      if (recommended && proposed === undefined) proposed = clean;
      if (options.length >= 6) break;
    }
  }
  return { question, options, proposed: proposed ?? options[0] };
}

const LIST_ITEM = /^\s*(?:[-*•]|\d{1,2}[.)]|\(?[A-Da-d][.)])\s+(.+)$/;

function listOptions(tail: string): string[] {
  const lines = tail.split("\n").slice(-15);
  const out: string[] = [];
  for (const line of lines) {
    const m = LIST_ITEM.exec(line);
    if (!m || !m[1]) continue;
    const label = (m[1].replace(/[*_`]/g, "").split(/\s+[-—–]\s+|:\s|\s\(/)[0] ?? "").trim();
    const short = words(label).slice(0, 6).join(" ");
    const clean = redactSummary(short, 40);
    if (clean) out.push(clean);
    if (out.length >= 6) break;
  }
  return out.length >= 2 ? out : [];
}

const LEAD_IN =
  /^.*?\b(?:should i|shall i|do you want me to|do you want to|would you like me to|would you like to|want me to|do you prefer|would you prefer)\s+/i;

function orOptions(tail: string): string[] {
  const sentences = tail
    .replace(/[*_`]/g, "")
    .split(/(?<=[.!?])\s+|\n/)
    .filter((s) => /\bor\b/i.test(s) && s.includes("?"));
  const sentence = sentences[sentences.length - 1];
  if (!sentence) return [];
  let body = sentence.replace(/\?.*$/, "");
  body = body.replace(LEAD_IN, "");
  const segs = body
    .split(/,\s*(?:or\s+)?|\s+or\s+/i)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 5);
  if (segs.length < 2) return [];
  const out: string[] = [];
  segs.forEach((seg, i) => {
    let w = words(seg.replace(/\b(instead|not)\b$/i, "").trim());
    if (i === 0) {
      w = w.slice(-4);
      while (w.length > 1 && /^(use|go|with|add|install|using|to|the)$/i.test(w[0] ?? "")) w.shift();
    } else {
      w = w.slice(0, 4);
    }
    const label = cleanLabel(w.join(" "));
    if (label) out.push(label);
  });
  return out.length >= 2 ? out : [];
}

export function askInfoFromText(text: string): AskInfo {
  const tail = tailOf(text);
  const para = lastParagraph(tail);
  let options = listOptions(tail);
  if (options.length === 0) options = orOptions(tail);
  let proposed: string | undefined = options[0];
  if (proposed === undefined && /\b(should i|shall i|want me to|do you want me to|would you like me to)\b/i.test(para)) {
    const body = para.replace(/[*_`]/g, "").replace(/\?.*$/, "").replace(LEAD_IN, "");
    const p = words(body).slice(0, 8).join(" ");
    if (p) proposed = redactSummary(p, 60);
  }
  return { question: para, options, proposed };
}

function askInfoFromBlock(b: Block): AskInfo {
  const ask = b.toolUses.find((t) => isAskTool(t.name));
  if (ask) {
    const info = askInfoFromTool(ask.input);
    if (info) return { ...info, question: info.question || lastParagraph(tailOf(b.text)) };
  }
  return askInfoFromText(b.text);
}

// ─── Action description + stack ───────────────────────────────────────

const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "Read", "NotebookEdit"]);

function inputRec(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" ? (input as Record<string, unknown>) : {};
}

function filePathOf(input: unknown): string | undefined {
  const r = inputRec(input);
  for (const k of ["file_path", "notebook_path", "path"]) {
    const v = r[k];
    if (typeof v === "string" && v) return v;
  }
  return undefined;
}

function describeBash(command: string): string {
  const segs = command.split(/&&|\|\||;|\|/).map((s) => s.trim()).filter(Boolean);
  const seg = segs.find((s) => !/^cd\s/.test(s)) ?? segs[0] ?? "";
  const w = words(seg).filter((x) => !/^[A-Z_]+=/.test(x)); // drop env assignments
  const cmd = w[0] ? basename(w[0]) : "";
  if (!cmd) return "Bash";
  const second = w[1];
  const keep = second !== undefined && !/[/\\.=:@]/.test(second.replace(/^-+/, "")) && second.length <= 20;
  return `Bash: ${keep ? `${cmd} ${second}` : cmd}`;
}

export function describeUse(use: Turn["toolUses"][number]): string {
  let d: string;
  if (use.name === "Bash") {
    const cmd = inputRec(use.input).command;
    d = typeof cmd === "string" ? describeBash(cmd) : "Bash";
  } else if (FILE_TOOLS.has(use.name)) {
    const p = filePathOf(use.input);
    const b = p ? basename(p) : "";
    d = b ? `${use.name}: ${SENSITIVE_FILE.test(b) ? "[file]" : b}` : use.name;
  } else {
    d = use.name;
  }
  return redactSummary(d);
}

function describeAction(uses: Turn["toolUses"]): string | undefined {
  const use = [...uses].reverse().find((t) => !isAskTool(t.name));
  return use ? describeUse(use) : undefined;
}

function stackFromPaths(paths: string[]): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    const b = basename(p).toLowerCase();
    if (b === "package.json") out.add("node");
    const ext = b.includes(".") ? b.slice(b.lastIndexOf(".") + 1) : "";
    if (ext === "ts" || ext === "tsx") out.add("ts");
    else if (ext === "js" || ext === "jsx" || ext === "mjs" || ext === "cjs") out.add("js");
    else if (ext === "py") out.add("python");
    else if (ext === "rs") out.add("rust");
    else if (ext === "go") out.add("go");
    else if (ext === "java") out.add("java");
    else if (ext === "rb") out.add("ruby");
  }
  return [...out].sort();
}

// ─── Type classification ──────────────────────────────────────────────

const TYPE_PATTERNS: Array<[DecisionType, RegExp]> = [
  ["destructive", /\b(delete|deleting|remove|removing|rm|force|overwrite|migrat\w*|reset|drop|wipe|purge|truncate)\b/g],
  [
    "library_choice",
    /\b(install\w*|dependenc\w*|librar\w*|package\w*|npm|pnpm|yarn|pip|cargo|vs\.?|versus|framework|module)\b|\buse\b[^.?]{1,40}\bor\b/g,
  ],
  ["file_placement", /\b(file|files|folder|directory|path|where|location|rename|move)\b/g],
  ["done_ness", /\b(done|finished|finish|complete\w*|ship|shipping|ready|wrap up)\b/g],
  ["scope", /\b(also|only|skip|just|more|less|out of scope|extra|additionally|instead)\b/g],
];
// tie-break order, most specific first
const TYPE_PRIORITY: DecisionType[] = ["destructive", "library_choice", "file_placement", "done_ness", "scope"];

/** Descriptions of read-only tool actions say nothing about intent; filenames mislead keywords. */
const READ_ONLY_DESC = /^\s*(Read|Glob|Grep|LS)(:|\s*$)/;
const FILE_LIKE = /\S*[\\/]\S*|\S+\.[A-Za-z0-9]{1,6}\b\S*/g;

/**
 * Decision type from the AGENT side only (its question, options, or proposed action). Never pass the
 * user's reply: the type is a model input and a baseline feature, so using the reply would leak the outcome.
 */
export function classify(...texts: Array<string | undefined>): DecisionType {
  const hay = texts
    .filter((t): t is string => !!t && !READ_ONLY_DESC.test(t))
    .map((t) => t.replace(FILE_LIKE, " "))
    .join(" \n ")
    .toLowerCase();
  let best: DecisionType = "ask_or_proceed";
  let bestScore = 0;
  for (const type of TYPE_PRIORITY) {
    const re = TYPE_PATTERNS.find(([t]) => t === type)?.[1];
    if (!re) continue;
    const score = (hay.match(re) ?? []).length;
    if (score > bestScore) {
      best = type;
      bestScore = score;
    }
  }
  return best;
}

// ─── Answer + correction matching ─────────────────────────────────────

export const CORRECTION_START =
  /^\s*(?:no|nope|don'?t|do not|stop|wait|hold on|hmm+|actually|instead|revert|undo|wrong|let'?s not|lets not|can you instead|could you instead|rather|just(?=\s+\S))\b/i;
const CORRECTION_ANY = /\b(instead|don'?t|do not|revert|undo|rather than|let'?s not|lets not)\b/i;
const CORRECTION_ANY_WINDOW = 300; // contains-anywhere markers only scan the opening of a message
const MAX_CORRECTION_LEN = 400; // longer messages are new task prompts, not corrections
const PASTED_LED = /^\s*(<pasted_content|\[Image\b)/i;
const REVERT = /\b(revert|undo|roll ?back)\b/i;
const INTERRUPTED = /^\s*\[Request interrupted by user/i;
const INTERRUPTED_FOR_TOOL = /^\s*\[Request interrupted by user for tool use/i;
export const YES =
  /^\s*(yes|yeah|yep|yup|sure|ok|okay|k|go ahead|go|do it|sounds good|please do|proceed|continue|lgtm|ship it|looks good|approved?|y)\b/i;
const NO = /^\s*(no|nope|n)\b[\s.!]*$/i;
const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth"];

export function isCorrection(text: string): boolean {
  if (text.length > MAX_CORRECTION_LEN || PASTED_LED.test(text)) return false;
  return CORRECTION_START.test(text) || CORRECTION_ANY.test(text.slice(0, CORRECTION_ANY_WINDOW));
}

export function matchOption(text: string, options: string[]): string | undefined {
  const t = text.toLowerCase();
  const num = /^\s*(?:option\s*|#)?(\d)\b/.exec(t);
  if (num?.[1]) {
    const o = options[Number(num[1]) - 1];
    if (o) return o;
  }
  const letter = /^\s*(?:option\s*)?([a-d])[.)]?\s*$/.exec(t);
  if (letter?.[1]) {
    const o = options["abcd".indexOf(letter[1])];
    if (o) return o;
  }
  const ord = new RegExp(`\\b(${ORDINALS.join("|")})\\b`).exec(t);
  if (ord?.[1] && /\b(option|one|choice)\b/.test(t)) {
    const o = options[ORDINALS.indexOf(ord[1])];
    if (o) return o;
  }
  const hits = options.filter((o) => {
    const l = o.toLowerCase();
    return l.length >= 2 && t.includes(l);
  });
  return hits.length === 1 ? hits[0] : undefined;
}

function summarizeAnswer(text: string, info: AskInfo): string {
  const short = text.trim().length <= 40;
  const m = matchOption(text, info.options);
  if (m) return m;
  if (short && YES.test(text)) return info.proposed ?? "yes";
  if (short && NO.test(text)) return "no";
  return redactSummary(firstSentence(text));
}

/** First `"question"="answer"` pair from an AskUserQuestion tool_result. */
function parseFirstAnswer(content: string): string | undefined {
  const m = /"((?:[^"\\]|\\.)*)"\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(content);
  const a = m?.[2]?.trim();
  return a ? a : undefined;
}

// ─── Main ─────────────────────────────────────────────────────────────

function groupBySession(turns: Turn[]): Turn[][] {
  const groups = new Map<string, Turn[]>();
  for (const t of turns) {
    const g = groups.get(t.sessionId);
    if (g) g.push(t);
    else groups.set(t.sessionId, [t]);
  }
  return [...groups.values()];
}

function lastSentence(raw: string): string {
  const t = stripCode(raw).trim();
  const parts = t.split(/\n|(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

/** Description of the agent's most recent action in the window, else `said: <summary>`. */
function describeWindow(blocks: Block[]): string | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const d = describeAction(blocks[i]?.toolUses ?? []);
    if (d) return d;
  }
  for (let i = blocks.length - 1; i >= 0; i--) {
    const s = lastSentence(blocks[i]?.text ?? "");
    if (s) return `said: ${redactSummary(s, 70)}`;
  }
  return undefined;
}

/**
 * Per-decision side context. IN MEMORY ONLY: never persist or log. Every string is already
 * passed through redactSummary (single line, secrets/paths/code stripped, truncated), but
 * it is still derived from raw agent/user text, so consumers must redact again before reuse.
 */
export interface DecisionExtra {
  /** Descriptions of the last up-to-5 agent actions before the decision's turn. */
  recentActions: string[];
  /** Last assistant text before the decision's turn (redacted, <=400 chars). */
  agentSummary: string;
  /** Last up-to-3 tool results strictly before the decision's turn, oldest first. */
  lastToolResults: Array<{ ok: boolean; snippet: string }>;
  /** The user's reply (redacted, <=200 chars); for tool-sourced decisions, the chosen answer. */
  userText: string;
}

/**
 * Raw (unredacted) per-decision context for the offline CEILING TEST only. IN MEMORY ONLY:
 * never persist, log, or wire into the daemon/product path.
 */
export interface DecisionFull {
  /** Last non-empty assistant text before the decision's human turn (raw, whitespace-collapsed, <=4000). */
  agentSummaryFull: string;
  /** Last <=3 tool results strictly before it, oldest first (raw, whitespace-collapsed, <=2000 each). */
  toolResultsFull: { ok: boolean; text: string }[];
  /** First human prompt of the session (raw, whitespace-collapsed, <=1500). */
  goalFull?: string;
}

const collapse = (s: string, n: number): string => s.replace(/\s+/g, " ").trim().slice(0, n);

export function extractDecisions(
  turns: Turn[],
  opts: { userId?: string; contextOut?: Map<string, DecisionExtra>; fullOut?: Map<string, DecisionFull> } = {},
): Decision[] {
  const userId = opts.userId ?? "local";
  const out: Decision[] = [];

  for (const session of groupBySession(turns)) {
    const goalFull = opts.fullOut
      ? collapse(session.find((t) => t.role === "user" && t.isHuman)?.text ?? "", 1500)
      : "";
    // `since` = assistant blocks seen since the previous human turn
    let since: Block[] = [];
    let open: Block | undefined; // block currently being merged
    let lastWasAssistant = false;
    let humanSeen = 0;
    const recentPaths: string[] = [];
    const usesById = new Map<string, Turn["toolUses"][number]>();
    const actions: string[] = []; // redacted descriptions of agent tool actions so far
    let lastAgentText = ""; // latest non-empty assistant text (raw, in memory)
    const results: Array<{ isError: boolean; content?: string }> = []; // tool results before current turn
    let pendingResults: Turn["toolResults"] = [];
    // The user refused a tool use in the current window and no new agent action has followed yet:
    // their next message (an Esc marker, or a redirect) is part of the refusal, not an accept.
    let refusedJustNow = false;
    // Files the agent edited that the user hasn't changed since: path -> the tool that edited it.
    const agentEdits = new Map<string, string>();

    for (const turn of session) {
      // Their own edit of a file the agent just wrote: a correction of that action. Handled apart so
      // it never disturbs the window of messages around it.
      if (turn.userEdited !== undefined) {
        const tool = agentEdits.get(turn.userEdited);
        const path = tool ? rewrittenPath(turn.userEdited, turn.cwd) : undefined;
        agentEdits.delete(turn.userEdited);
        if (tool && path) {
          out.push({
            id: sha1(`${turn.sessionId}:${turn.uuid}`),
            userId,
            timestamp: turn.timestamp,
            source: "history",
            agent: "claude_code",
            chosenBy: "user",
            context: { ...(turn.repo ? { repo: turn.repo } : {}), stack: stackFromPaths([path]), phase: "unknown" },
            type: rewriteCategory(tool, path),
            options: [],
            proposed: redactSummary(`${tool}: ${path}`, 160),
            chosen: REWRITTEN,
            signal: "edit",
            outcome: { status: "reverted" },
          });
        }
        continue;
      }
      // results of the previous turn become visible only to later turns ("strictly before")
      for (const r of pendingResults) results.push(r);
      if (results.length > 3) results.splice(0, results.length - 3);
      pendingResults = turn.role !== "assistant" && !turn.isHuman ? turn.toolResults : [];

      const mk = (
        u: Turn,
        userText: string,
      ): Pick<Decision, "id" | "userId" | "timestamp" | "source" | "agent" | "chosenBy" | "context"> => ({
        id: ((id) => {
          opts.fullOut?.set(id, {
            agentSummaryFull: collapse(lastAgentText, 4000),
            toolResultsFull: results.map((r) => ({ ok: !r.isError, text: collapse(r.content ?? "", 2000) })),
            ...(goalFull ? { goalFull } : {}),
          });
          opts.contextOut?.set(id, {
            recentActions: actions.slice(-5),
            agentSummary: redactSummary(lastAgentText, 400),
            lastToolResults: results.map((r) => ({ ok: !r.isError, snippet: redactSummary(r.content ?? "", 160) })),
            userText: redactSummary(userText, 200),
          });
          return id;
        })(sha1(`${u.sessionId}:${u.uuid}`)),
        userId,
        timestamp: u.timestamp,
        source: "history",
        agent: "claude_code",
        chosenBy: "user",
        context: {
          ...(u.repo ? { repo: u.repo } : {}),
          stack: stackFromPaths(recentPaths),
          phase: "unknown",
        },
      });

      if (turn.role === "assistant") {
        refusedJustNow = false; // the agent moved on to something new
        if (lastWasAssistant && open) {
          open.text = [open.text, turn.text].filter(Boolean).join("\n");
          open.toolUses = open.toolUses.concat(turn.toolUses);
        } else {
          open = { text: turn.text, toolUses: [...turn.toolUses] };
          since.push(open);
        }
        lastWasAssistant = true;
        if (open && open.text.trim()) lastAgentText = open.text;
        for (const u of turn.toolUses) {
          if (u.id) usesById.set(u.id, u);
          if (!isAskTool(u.name)) actions.push(describeUse(u));
          const p = filePathOf(u.input);
          if (p) recentPaths.push(p);
          if (p && FILE_TOOLS.has(u.name) && u.name !== "Read") agentEdits.set(p, u.name);
        }
        if (recentPaths.length > 20) recentPaths.splice(0, recentPaths.length - 20);
        continue;
      }
      lastWasAssistant = false;
      if (!turn.isHuman) {
        // 1) AskUserQuestion answers arrive as tool_result content, not as a human turn.
        const lastBlock = since[since.length - 1];
        const ask = lastBlock?.toolUses.find((t) => isAskTool(t.name));
        const res = ask ? turn.toolResults.find((r) => r.toolUseId === ask.id) : undefined;
        if (lastBlock && ask && res && !res.isError) {
          const info = askInfoFromBlock(lastBlock);
          const answer = parseFirstAnswer(res.content ?? "");
          if (answer) {
            const eq = info.options.find((o) => o.toLowerCase() === answer.trim().toLowerCase());
            const chosen = eq ?? redactSummary(answer);
            const accepted = info.proposed !== undefined && chosen.toLowerCase() === info.proposed.toLowerCase();
            out.push({
              ...mk(turn, chosen),
              type: classify(info.question, info.options.join(" ")),
              options: info.options,
              ...(info.proposed ? { proposed: info.proposed } : {}),
              chosen,
              signal: accepted ? "accept" : "answer",
              outcome: { status: "kept" },
            });
          }
          continue;
        }
        // 2) user-sourced permission decisions (config/hook/classifier are not the user)
        const pres = turn.toolResults.find(
          (r) => r.permission && r.permission.source.toLowerCase().startsWith("user"),
        );
        const use = pres ? usesById.get(pres.toolUseId) : undefined;
        if (pres?.permission && use && !isAskTool(use.name)) {
          const proposed = describeUse(use);
          const accept = pres.permission.decision === "accept";
          out.push({
            ...mk(turn, accept ? "accept" : "reject"),
            type: classify(proposed),
            options: [],
            proposed,
            chosen: accept ? "accept" : "reject",
            signal: accept ? "accept" : "correction",
            outcome: { status: accept ? "kept" : "reverted" },
          });
          if (!accept) refusedJustNow = true;
        }
        continue; // tool results do not close the window
      }

      const blocks = since;
      since = [];
      open = undefined;
      const refused = refusedJustNow;
      refusedJustNow = false;
      humanSeen++;
      if (humanSeen === 1) continue; // task goal, not a decision
      const last = blocks[blocks.length - 1];
      if (!last) continue;

      const text = turn.text;
      const lastIsAsk = last.toolUses.some((t) => isAskTool(t.name));
      const windowDesc = describeWindow(blocks);

      // 3) interrupted
      if (INTERRUPTED.test(text)) {
        if (refused) continue; // the refusal was already recorded from the tool result
        // Esc at a permission prompt ("[Request interrupted by user for tool use]"): the tool never ran.
        if (INTERRUPTED_FOR_TOOL.test(text) && windowDesc && !windowDesc.startsWith("said:")) {
          out.push({
            ...mk(turn, text),
            type: classify(windowDesc),
            options: [],
            proposed: windowDesc,
            chosen: "reject",
            signal: "correction",
            outcome: { status: "reverted" },
          });
          continue;
        }
        out.push({
          ...mk(turn, text),
          type: classify(windowDesc),
          options: [],
          ...(windowDesc ? { proposed: windowDesc } : {}),
          chosen: "interrupted",
          signal: "correction",
          outcome: { status: "kept" },
        });
        continue;
      }

      const questionLike = !lastIsAsk && isQuestionBlock(last);
      const info = questionLike ? askInfoFromBlock(last) : undefined;

      // 4) correction markers
      if (isCorrection(text)) {
        const proposed = info?.proposed ?? windowDesc;
        const revert = REVERT.test(text.slice(0, CORRECTION_ANY_WINDOW));
        out.push({
          ...mk(turn, text),
          type: classify(info?.question, proposed),
          options: info?.options ?? [],
          ...(proposed ? { proposed } : {}),
          chosen: redactSummary(firstSentence(text)),
          signal: revert ? "revert" : "correction",
          outcome: { status: "reverted" },
        });
        continue;
      }

      // 5) text answer to a question
      if (info) {
        const affirm = YES.test(text);
        const matched = affirm ? undefined : matchOption(text, info.options);
        const chosen = matched
          ? matched
          : affirm
            ? (info.proposed ?? "accept")
            : NO.test(text)
              ? "no"
              : PASTED_LED.test(text)
                ? "new instruction"
                : redactSummary(firstSentence(text));
        out.push({
          ...mk(turn, text),
          type: classify(info.question, info.options.join(" ")),
          options: info.options,
          ...(info.proposed ? { proposed: info.proposed } : {}),
          chosen,
          signal: affirm ? "accept" : "answer",
          outcome: { status: "kept" },
        });
        continue;
      }

      // 6) user moves on: implicit accept of the agent's last action (not after they refused it)
      if (!windowDesc || refused) continue;
      out.push({
        ...mk(turn, text),
        type: classify(windowDesc),
        options: [],
        proposed: windowDesc,
        chosen: PASTED_LED.test(text) ? "new instruction" : "accept",
        signal: "accept",
        outcome: { status: "kept" },
      });
    }
  }
  return out;
}

export interface SessionDecisions {
  sessionId: string;
  startedAt: string;
  decisions: Decision[];
  /**
   * Raw text of the session's first human turn. IN MEMORY ONLY: never persist or log it;
   * consumers must summarize/redact before any use.
   */
  firstPrompt?: string;
  /** Per decision id: in-memory-only side context (see DecisionExtra); never persist. */
  context: Record<string, DecisionExtra>;
  /** Only when includeFull was requested: raw context per decision id. See DecisionFull. IN MEMORY ONLY. */
  full?: Record<string, DecisionFull>;
}

/**
 * Same extraction as extractDecisions, grouped per session. `startedAt` is the timestamp of the
 * session's first turn. Sorted by startedAt (stable); sessions with no decisions are omitted.
 */
export function extractDecisionsBySession(turns: Turn[], opts: { userId?: string; includeFull?: boolean } = {},
): SessionDecisions[] {
  const out: SessionDecisions[] = [];
  for (const group of groupBySession(turns)) {
    const contextOut = new Map<string, DecisionExtra>();
    const fullOut = opts.includeFull === true ? new Map<string, DecisionFull>() : undefined;
    const decisions = extractDecisions(group, {
      ...(opts.userId !== undefined ? { userId: opts.userId } : {}),
      contextOut,
      ...(fullOut ? { fullOut } : {}),
    });
    if (decisions.length === 0) continue;
    const context: Record<string, DecisionExtra> = {};
    for (const d of decisions) {
      const c = contextOut.get(d.id);
      if (c) context[d.id] = c;
    }
    const firstPrompt = group.find((t) => t.role === "user" && t.isHuman)?.text;
    let full: Record<string, DecisionFull> | undefined;
    if (fullOut) {
      full = {};
      for (const d of decisions) {
        const f = fullOut.get(d.id);
        if (f) full[d.id] = f;
      }
    }
    out.push({
      sessionId: group[0]!.sessionId,
      startedAt: group[0]!.timestamp,
      decisions,
      ...(firstPrompt !== undefined ? { firstPrompt } : {}),
      context,
      ...(full ? { full } : {}),
    });
  }
  return out.sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
}

/** Pure diagnostics for extraction coverage. */
export function extractionStats(turns: Turn[]): {
  humanTurns: number;
  firstInSession: number;
  decisions: number;
  bySignal: Record<string, number>;
} {
  const humanTurns = turns.filter((t) => t.role === "user" && t.isHuman).length;
  const firstInSession = groupBySession(turns).filter((g) => g.some((t) => t.role === "user" && t.isHuman)).length;
  const ds = extractDecisions(turns);
  const bySignal: Record<string, number> = {};
  for (const d of ds) {
    const k = d.signal ?? "none";
    bySignal[k] = (bySignal[k] ?? 0) + 1;
  }
  return { humanTurns, firstInSession, decisions: ds.length, bySignal };
}

/**
 * How the user answered, over a set of history decisions. `moved_on` are the implicit accepts: the
 * agent acted and the user's next message carried on (`movedOnWithInstruction` of them led with a
 * new pasted instruction). Those are NOT refusals: the action had already run.
 */
export interface SignalBreakdown {
  accepted: number;
  rejected: number;
  /** Esc / [Request interrupted by user] with no tool-use refusal recorded. */
  interrupted: number;
  answered: number;
  corrected: number;
  movedOn: number;
  movedOnWithInstruction: number;
  other: number;
}

export function signalBreakdown(decisions: Decision[]): SignalBreakdown {
  const b: SignalBreakdown = { accepted: 0, rejected: 0, interrupted: 0, answered: 0, corrected: 0, movedOn: 0, movedOnWithInstruction: 0, other: 0 };
  for (const d of decisions) {
    if (d.source !== "history") continue;
    if (d.chosen === "accept") b.accepted++;
    else if (d.chosen === "reject") b.rejected++;
    else if (d.chosen === "interrupted") b.interrupted++;
    else if (d.signal === "accept") {
      b.movedOn++;
      if (d.chosen === "new instruction") b.movedOnWithInstruction++;
    } else if (d.signal === "answer") b.answered++;
    else if (d.signal === "correction" || d.signal === "revert" || d.signal === "edit") b.corrected++;
    else b.other++;
  }
  return b;
}
