/**
 * Auto-answer for permission prompts, earned per decision type and switched on only by the user.
 *
 *  1. Every permission prompt the hook daemon sees is decided in shadow by the local decider (dogfood.ts).
 *     When the outcome is known, one record is appended to <.personify>/permission-log.jsonl:
 *     decision type, tool name, a coarse redacted description ("Bash: git add"), P(approve), the
 *     threshold the API applied, the outcome. No full commands, paths or repo names.
 *  2. `promotionStatus` reads that log: a type is READY when, over its recent shadow records, the
 *     model would have acted often enough and was right when it would have.
 *  3. When a type first becomes ready, the user is told (desktop notification, `personify status`,
 *     `personify inbox`, `personify auto`). Nothing changes until they run `personify auto on <type>`.
 *  4. For an "auto" type, a permission prompt gets a live `decide`; if the API says act, the hook
 *     answers "allow" and the user never sees the prompt. Otherwise the prompt is shown as usual.
 *  5. Never auto-answered, whatever the mode: credential access, the user's red lines (delete files,
 *     force push, history rewrite, migrations, new dependencies, custom paths), destructive actions.
 *  6. If the user interrupts an auto-answered tool or corrects it in their next message, that type
 *     goes back to shadow and has to earn READY again.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentEvent, AgentName, AutonomySetting, DecisionType, RedLine } from "../shared/schema.js";
import { classify } from "../ingest/decisions.js";
import { ece } from "../core/calibration/metrics.js";
import { credentialEscalation } from "../engine/gate.js";
import { effectsOf, inMigrations, type RedAction } from "../engine/commandShape.js";
import { neverAnswerReason, questionsFromTool } from "../engine/behaviour/questionGuard.js";

export const LOG_FILE = "permission-log.jsonl";
export const OFFERS_FILE = "auto-offers.json";

/** Thresholds for READY. Deliberately conservative: acting for the user is the hard-to-undo step. */
export const PROMOTION = {
  /** Most recent shadow records looked at, per type. */
  window: 100,
  /** Labelled shadow records needed before a type can be offered. */
  minLabelled: 50,
  /** Of those, cases where the model would have acted (P >= threshold). */
  minWouldAct: 20,
  /** Share of would-act cases the user actually approved. */
  minPrecision: 0.9,
  /** The most recent would-act cases must contain no rejection. */
  cleanTail: 10,
  /** Live (non-replay) shadow records needed, none a wrong would-act: replayed history alone never makes a type READY. */
  minLive: 10,
} as const;

export type Gates = { [K in keyof typeof PROMOTION]: number };

/**
 * For a category the user already allows in their own agent settings (trust level "auto"): half the
 * samples. Precision and the clean tail are the same.
 */
export const TRUSTED_GATES: Gates = { ...PROMOTION, minLabelled: 25, minWouldAct: 10, minLive: 5 };

/** "90% sure" has to mean right 9 times in 10: calibration error over the window must be under this. */
export const MAX_ECE = 0.05;

/** Types that can never be switched to auto. */
export const NEVER_AUTO: ReadonlySet<DecisionType> = new Set<DecisionType>(["destructive"]);

export type PermissionOutcome = "accepted" | "rejected" | "undone";

export interface PermissionRecord {
  ts: string;
  type: DecisionType;
  tool: string;
  /** Redacted one-line description of what the agent wanted, e.g. "Bash: git add" (same form the store keeps). Absent on older records. */
  what?: string;
  p: number;
  threshold: number;
  /** It would not act here whatever `p` says: too little history for the action, or you refuse it. */
  held?: boolean;
  outcome: PermissionOutcome;
  /** true = live decision (the type was on auto); false = shadow. */
  live: boolean;
  /** true = the daemon answered "allow" for the user. */
  auto?: boolean;
  /** "replay" = scored offline from history (`personify replay`); absent = a live prompt. */
  source?: "replay";
  /** Claude Code's permission_mode when the prompt fired ("default", "plan", "auto", ...). Absent on records from before this was logged. */
  mode?: string;
  /** Repo name, so trust can be earned per repo. Absent on older and replayed records. */
  repo?: string;
  /** The agent that asked. Absent = Claude Code. */
  agent?: AgentName;
}

/** Records of one repo only (for per-repo readiness). */
export const inRepo = (records: PermissionRecord[], repo?: string): PermissionRecord[] => (repo ? records.filter((r) => r.repo === repo) : records);

/**
 * Modes where Claude Code answers permissions itself (a classifier, or no checks), so a tool that
 * ran proves nothing about what the user decided.
 */
export const SELF_APPROVING_MODES: ReadonlySet<string> = new Set(["auto", "bypassPermissions", "dontAsk"]);

/** True when a live record is evidence of the user's own decision: the mode is known and not self-approving. */
export function isUserDecision(r: Pick<PermissionRecord, "mode">): boolean {
  return typeof r.mode === "string" && r.mode !== "" && !SELF_APPROVING_MODES.has(r.mode);
}

/** Cases where it would have answered. */
export const wouldAnswer = (r: Pick<PermissionRecord, "p" | "threshold" | "held">): boolean => r.p >= r.threshold && !r.held;

// ─── classification and guards ─────────────────────────────────────────

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The decision type of a permission prompt, from the tool and its (already redacted) command or path. */
export function permissionType(event: AgentEvent): DecisionType {
  const t = event.tool;
  if (!t) return "ask_or_proceed";
  const what = str(t.input.command) || str(t.input.file_path) || str(t.input.path) || str(t.input.url);
  return classify(`${t.name}: ${what}`);
}

/** Words to go by when a command can't be parsed. */
const ACTION_LINES: Record<string, RegExp> = {
  delete_files: /\b(rm|rmdir|unlink|shred|del|trash)\b|\bgit\s+(rm|clean)\b|\bfind\b[^\n]*\s-delete\b/i,
  force_push: /\bgit\b[^\n;&|]*\bpush\b[^\n;&|]*(\s--force\b|\s--force-with-lease\b|\s-f\b|\s\+\S)/i,
  rewrite_history: /\bgit\b[^\n;&|]*\b(rebase|filter-branch|filter-repo|commit\s+--amend|reset\s+--hard)\b/i,
  db_migration: /\b(migrate|migration|prisma\s+db\s+push|alembic\s+upgrade|knex\s+migrate|rails\s+db:)\b/i,
  add_dependency: /\b(npm|pnpm|yarn|bun)\s+(i|install|add)\b|\bpip3?\s+install\b|\buv\s+(add|pip\s+install)\b|\bpoetry\s+add\b|\bcargo\s+add\b|\bgo\s+get\b|\bgem\s+install\b|\bbrew\s+install\b/i,
};

function globToRegExp(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*").replace(/\?/g, ".");
  return new RegExp(esc, "i");
}

/** Why this permission must stay with the user, or null. `raw` is the hook's raw tool input. */
export function neverAutoReason(event: AgentEvent, type: DecisionType, redLines: RedLine[], raw?: Record<string, unknown>): string | null {
  const t = event.tool;
  if (!t) return "no_tool";
  if (t.name === "AskUserQuestion") {
    // Answering happens in the engine (per question category). These are the ones nobody may answer.
    const questions = questionsFromTool(raw ?? t.input);
    if (questions.length === 0) return "question";
    const why = questions.map((q) => neverAnswerReason(q, redLines)).find((w) => w !== null);
    return why ? `question:${why}` : null;
  }
  if (NEVER_AUTO.has(type)) return type;
  const cred = credentialEscalation({ tool: t.name, input: raw ?? (t.input as Record<string, unknown>) });
  if (cred) return `credential:${cred.rule}`;
  return redLineHit(event, redLines, raw);
}

const FILE_WRITERS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/**
 * Which of the user's red lines this action crosses, or null. Checked on its own, whatever else is true
 * of the action. It goes by what the action does, not by words that appear in it (commandShape.ts).
 */
export function redLineHit(event: AgentEvent, redLines: RedLine[], raw?: Record<string, unknown>): string | null {
  const t = event.tool;
  if (!t || !redLines.length) return null;
  const command = raw?.command ?? t.input.command;
  const argv = Array.isArray(command) ? command.filter((x): x is string => typeof x === "string") : str(command);
  const files = [str(raw?.file_path) || str(t.input.file_path), str(raw?.path) || str(t.input.path), str(raw?.notebook_path) || str(t.input.notebook_path)].filter(Boolean);
  const done = effectsOf(argv, event.cwd);
  const paths = [...done.paths, ...files];
  if (FILE_WRITERS.has(t.name) && files.some(inMigrations)) done.actions.add("db_migration");
  for (const line of redLines) {
    if (line.kind === "action") {
      if (done.actions.has(line.action as RedAction)) return `red_line:${line.action}`;
      // Couldn't be read to the end: go by the words, which errs towards asking.
      if (done.unread && ACTION_LINES[line.action]?.test(String(argv))) return `red_line:${line.action}`;
    } else if (line.kind === "path" && line.glob) {
      const re = globToRegExp(line.glob);
      if (paths.some((p) => re.test(p)) || (done.unread && re.test(String(argv)))) return "red_line:path";
    }
  }
  return null;
}

// ─── the log ───────────────────────────────────────────────────────────

export function logPath(dir: string): string {
  return join(dir, LOG_FILE);
}

const MAX_LINES = 5000;

export function appendRecord(dir: string, rec: PermissionRecord): void {
  const path = logPath(dir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  if (lines.length > MAX_LINES) writeFileSync(path, `${lines.slice(-MAX_LINES / 2).join("\n")}\n`, { mode: 0o600 });
}

/** One agent's records: readiness in one agent never counts toward another. */
export function readRecords(dir: string, agent: AgentName = "claude_code"): PermissionRecord[] {
  try {
    const out: PermissionRecord[] = [];
    for (const l of readFileSync(logPath(dir), "utf8").split("\n")) {
      if (!l.trim()) continue;
      try {
        const r = JSON.parse(l) as PermissionRecord;
        if (typeof r.type === "string" && typeof r.p === "number" && typeof r.threshold === "number" && (r.agent ?? "claude_code") === agent) out.push(r);
      } catch {
        /* skip a torn line */
      }
    }
    return out;
  } catch {
    return [];
  }
}

// ─── promotion ─────────────────────────────────────────────────────────

export interface TypeStatus {
  type: DecisionType;
  labelled: number;
  wouldAct: number;
  rightWhenActing: number;
  precision: number | null;
  /** Rejections among the most recent would-act cases. */
  recentMisses: number;
  ready: boolean;
  /** What is still missing, in words, when not ready. */
  missing: string[];
  /** Auto-answered decisions the user later rejected or undid (live). */
  autoUndone: number;
  /** Shadow records from live prompts (not replayed history). */
  liveShadow: number;
  /** The newest answers in a row where it would have answered and matched you. */
  streak: number;
  /** Calibration error over the same window; null with no records. */
  ece: number | null;
}

export function promotionStatus(
  records: PermissionRecord[],
  type: DecisionType,
  gates: Gates = PROMOTION,
  /** false = the caller applies its own calibration rule (the behaviours do). */
  checkCalibration = true,
): TypeStatus {
  const all = records.filter((r) => r.type === type);
  // Shadow records only: live ones were shaped by the auto answer itself. An undone auto answer
  // still counts as a miss so a type that was paused must earn READY again.
  const shadow = all.filter((r) => !r.live).slice(-gates.window);
  const undone = all.filter((r) => r.auto && r.outcome !== "accepted");
  const wa = shadow.filter(wouldAnswer);
  const right = wa.filter((r) => r.outcome === "accepted").length;
  const precision = wa.length ? right / wa.length : null;
  const lastUndo = undone.length ? undone[undone.length - 1]!.ts : null;
  const tail = wa.filter((r) => lastUndo === null || r.ts > lastUndo).slice(-gates.cleanTail);
  const recentMisses = wa.slice(-gates.cleanTail).filter((r) => r.outcome !== "accepted").length;
  // Live = a prompt the user answered. Records from self-approving modes, or from before the mode
  // was logged, can't be told apart from Claude Code approving on its own, so they don't count.
  const live = all.filter((r) => !r.live && r.source !== "replay" && isUserDecision(r));
  const liveMisses = live.filter((r) => wouldAnswer(r) && r.outcome !== "accepted").length;
  const missing: string[] = [];
  if (NEVER_AUTO.has(type)) missing.push("this type always asks you");
  if (shadow.length < gates.minLabelled) missing.push(`${gates.minLabelled - shadow.length} more answered prompts`);
  if (wa.length < gates.minWouldAct) missing.push(`${gates.minWouldAct - wa.length} more cases it is sure enough to answer`);
  if (precision !== null && precision < gates.minPrecision) missing.push(`accuracy ${Math.round(precision * 100)}% (needs ${gates.minPrecision * 100}%)`);
  if (recentMisses > 0) missing.push(`${recentMisses} recent miss${recentMisses === 1 ? "" : "es"}`);
  if (lastUndo !== null && tail.length < gates.cleanTail) missing.push(`${gates.cleanTail - tail.length} clean cases since you last undid an answer`);
  if (live.length < gates.minLive) missing.push(`${gates.minLive - live.length} more live prompts (replayed history alone is not enough)`);
  else if (liveMisses > 0) missing.push(`${liveMisses} live miss${liveMisses === 1 ? "" : "es"}`);
  const error = ece(shadow.map((r) => r.p), shadow.map((r) => (r.outcome === "accepted" ? 1 : 0)));
  // Judged once there is a full sample: below it the number is noise, and the type isn't ready anyway.
  if (checkCalibration && shadow.length >= gates.minLabelled && error !== null && error >= MAX_ECE) {
    missing.push(`calibration error ${error.toFixed(3)} (needs under ${MAX_ECE})`);
  }
  let streak = 0;
  while (streak < wa.length && wa[wa.length - 1 - streak]!.outcome === "accepted") streak++;
  return {
    type, streak, ece: error, labelled: shadow.length, wouldAct: wa.length, rightWhenActing: right, precision, recentMisses,
    ready: missing.length === 0, missing, autoUndone: undone.length, liveShadow: live.length,
  };
}

/** True when the live-records minimum is the only thing missing. */
export function blockedOnlyByLive(s: TypeStatus): boolean {
  return !s.ready && s.missing.length === 1 && /^\d+ more live prompts/.test(s.missing[0]!);
}

export function allStatuses(records: PermissionRecord[]): TypeStatus[] {
  const types = [...new Set(records.map((r) => r.type))].sort();
  return types.map((t) => promotionStatus(records, t));
}

export const TYPE_LABEL: Record<string, string> = {
  library_choice: "package and library commands",
  scope: "scope changes",
  file_placement: "file edits",
  ask_or_proceed: "routine commands and edits",
  destructive: "destructive actions",
  done_ness: "commands about finishing",
};

/** The name `personify auto on` takes for a permission type. "done_ness" there means the done check. */
export const autoName = (type: DecisionType): string => (type === "done_ness" ? "done_prompts" : type);

export function readyLine(s: TypeStatus): string {
  return `${TYPE_LABEL[s.type] ?? s.type}: right ${s.rightWhenActing} of ${s.wouldAct} times it would have answered. Turn on with \`personify auto on ${autoName(s.type)}\`.`;
}

// ─── modes and offers ──────────────────────────────────────────────────

export interface AutonomyStore {
  listAutonomy(): AutonomySetting[];
  upsertAutonomy(a: AutonomySetting): void;
}

export function modeOf(store: AutonomyStore, type: DecisionType): AutonomySetting["mode"] {
  return store.listAutonomy().find((a) => a.decisionType === type)?.mode ?? "shadow";
}

export function setMode(store: AutonomyStore, type: DecisionType, mode: AutonomySetting["mode"], sampleSize = 0): void {
  const prev = store.listAutonomy().find((a) => a.decisionType === type);
  store.upsertAutonomy({ ...(prev ?? { decisionType: type, sampleSize }), decisionType: type, mode, sampleSize: prev?.sampleSize ?? sampleSize });
}

export const READY_TITLE = "Personify is ready";
export const readyNotice = (s: TypeStatus, agent: AgentName = "claude_code"): string =>
  agent === "claude_code"
    ? `It matched your last ${s.streak} answers. Turn it on: personify auto on ${autoName(s.type)}`
    : `It matched your last ${s.streak} answers in ${agent === "cursor" ? "Cursor" : "Codex"}. Turn it on: personify auto on ${autoName(s.type)} --agent ${agent}`;

const offerKey = (type: DecisionType, agent: AgentName): string => (agent === "claude_code" ? type : `${type}@${agent}`);

/** Types that are READY, still only watched, and not yet offered. Marks them offered. */
export function takeNewOffers(
  dir: string,
  store: AutonomyStore,
  records: PermissionRecord[],
  /** The bar for a type (lower where your agent settings already allow it). */
  gates: (type: DecisionType) => Gates = () => PROMOTION,
  /** `records` are this agent's. `stillOff` says a type isn't switched on there yet. */
  agent: AgentName = "claude_code",
  stillOff: (type: DecisionType) => boolean = (t) => modeOf(store, t) === "shadow",
): TypeStatus[] {
  const path = join(dir, OFFERS_FILE);
  let offered: Record<string, string> = {};
  try {
    if (existsSync(path)) offered = JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
  } catch {
    offered = {};
  }
  const fresh = [...new Set(records.map((r) => r.type))].sort().map((t) => promotionStatus(records, t, gates(t))).filter((s) => s.ready && stillOff(s.type) && !offered[offerKey(s.type, agent)]);
  if (fresh.length) {
    for (const s of fresh) offered[offerKey(s.type, agent)] = new Date().toISOString();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify(offered), { mode: 0o600 });
  }
  return fresh;
}

/** Forget that a type was offered (after it is paused), so it can be offered again once it re-earns READY. */
export function clearOffer(dir: string, type: DecisionType, agent: AgentName = "claude_code"): void {
  const path = join(dir, OFFERS_FILE);
  try {
    const offered = JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
    delete offered[offerKey(type, agent)];
    writeFileSync(path, JSON.stringify(offered), { mode: 0o600 });
  } catch {
    /* nothing offered yet */
  }
}
