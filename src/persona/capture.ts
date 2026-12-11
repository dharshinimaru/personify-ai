/**
 * Fills in the situation and the options on each call as it is logged. The consult layer calls `track`
 * before it decides and `describe` after, so there is one place this happens for every agent.
 */
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { awaySince } from "../daemon/away.js";
import { parsePatch } from "../daemon/normalize/applyPatch.js";
import type { Store } from "../daemon/store.js";
import { questionsFromTool } from "../engine/behaviour/questionGuard.js";
import { relPath } from "../ingest/episodes.js";
import type { AgentEvent } from "../shared/schema.js";
import type { V3Record } from "../v3/record.js";
import type { SessionState } from "../v3/session.js";
import { choicesFor, firmWord, hasDeadline, repoFacts, stageInPrompt, taskTypeOf, UNKNOWN_FACTS, withPersonOption, type ActionHint } from "./situation.js";
import type { Situation } from "./types.js";

const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "apply_patch"]);
const TEST_RUN = /\b(npm|pnpm|yarn|bun)\s+(run\s+)?(test|typecheck)\b|\b(vitest|jest|pytest|mocha|rspec|phpunit)\b|\bgo\s+test\b|\bcargo\s+test\b|\bunittest\b/i;
const MAX_FILES = 50;

const obj = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const lineCount = (v: unknown): number => (typeof v === "string" && v ? v.split("\n").length : 0);

/** The files a tool call writes (repo-relative, inside the repo) and about how many lines. Content is counted, never kept. */
export function filesOf(event: AgentEvent, raw: unknown, root: string): { files: string[]; lines: number; created: boolean } {
  const t = event.tool;
  const none = { files: [], lines: 0, created: false };
  if (!t || !FILE_TOOLS.has(t.name)) return none;
  const input = obj(obj(raw).tool_input);
  const inside = (p: string): string[] => {
    const rel = p ? relPath(p, root) : "";
    return rel && !isAbsolute(rel) && !rel.startsWith("..") ? [rel] : [];
  };
  if (t.name === "apply_patch") {
    const patch = str(input.command);
    const parsed = parsePatch(patch);
    return { files: parsed.flatMap((f) => inside(f.path)), lines: patch.split("\n").filter((l) => l.startsWith("+")).length, created: parsed.some((f) => f.op === "Add") };
  }
  const edits = Array.isArray(input.edits) ? input.edits.reduce<number>((n, e) => n + lineCount(obj(e).new_string), 0) : 0;
  const path = str(t.input.file_path) || str(t.input.path) || str(t.input.notebook_path);
  return { files: inside(path), lines: lineCount(input.new_string) + lineCount(input.content) + lineCount(input.new_source) + edits, created: t.name === "Write" };
}

const add = (list: string[] | undefined, more: string[]): string[] => [...new Set([...(list ?? []), ...more])].slice(-MAX_FILES);

/** Keeps the session's position up to date. `known` = the repo is one you included, so its files may be listed. */
export function track(st: SessionState, event: AgentEvent, raw: unknown, root: string, known: boolean): void {
  if (event.kind === "prompt_submit") {
    const prompt = str(obj(raw).prompt);
    st.promptAt = event.timestamp;
    st.taskType = taskTypeOf(prompt);
    st.deadline = hasDeadline(prompt);
    st.stageSaid = stageInPrompt(prompt);
    st.repoFacts = known ? repoFacts(root) : UNKNOWN_FACTS;
    st.turnFiles = [];
    st.turnLines = 0;
    st.testsRan = false;
    return;
  }
  if (!st.repoFacts && known) st.repoFacts = repoFacts(root);
  if (event.kind === "stop") st.stopAt = event.timestamp;
  if (event.kind !== "pre_tool") return;
  const f = filesOf(event, raw, root);
  if (f.files.length) {
    st.files = add(st.files, f.files);
    st.turnFiles = add(st.turnFiles, f.files);
    st.turnLines = (st.turnLines ?? 0) + f.lines;
  }
  if (TEST_RUN.test(str(event.tool?.input.command))) st.testsRan = true;
}

export function situationOf(store: Store, st: SessionState, event: AgentEvent): Situation {
  const facts = st.repoFacts ?? UNKNOWN_FACTS;
  const since = st.promptAt ? Date.parse(event.timestamp) - Date.parse(st.promptAt) : 0;
  return {
    taskType: st.taskType ?? "other",
    language: facts.language,
    framework: facts.framework,
    step: st.tools,
    minutes: Math.max(0, Math.round(since / 60_000)),
    filesChanged: st.files?.length ?? 0,
    testsRun: st.testsRan === true,
    pendingFiles: st.turnFiles?.length ?? 0,
    pendingLines: st.turnLines ?? 0,
    away: awaySince(store, new Date(event.timestamp)) !== undefined,
    ...(facts.testsExist === undefined ? {} : { testsExist: facts.testsExist }),
    stage: st.stageSaid ?? facts.stage,
    deadline: st.deadline === true,
  };
}

/** The ids the consult may have logged for one event. */
const idsOf = (eventId: string): string[] => [`v3:${eventId}`, `v3:${eventId}:sentback`, `v3:${eventId}:answered`, `pre:${eventId}`];

/** Adds the situation, the options and the files to what was just logged for this event. Never throws. */
export function describe(store: Store, st: SessionState, event: AgentEvent, raw: unknown, root: string): void {
  try {
    for (const id of idsOf(event.id)) {
      const r = store.getV3(id);
      if (!r || r.situation) continue;
      const f = filesOf(event, raw, root);
      const command = str(event.tool?.input.command);
      const named = event.tool?.name === "AskUserQuestion" ? questionsFromTool(obj(raw).tool_input)[0] : undefined;
      const hint: ActionHint = {
        created: f.created,
        rename: /\b(git\s+)?mv\b/.test(command),
        ...(named ? { named: [named.proposed!, ...named.options.filter((o) => o !== named.proposed)] } : {}),
        wide: (st.turnFiles?.length ?? 0) >= 4 || /scope creep|size/.test(r.reason ?? ""),
      };
      const files = r.event === "stop" ? (st.turnFiles ?? []) : f.files;
      const next: V3Record = { ...r, situation: situationOf(store, st, event), choices: choicesFor(r.kind, hint), ...(files.length ? { files } : {}) };
      // A permission prompt answered for them is already a settled choice.
      store.upsertV3(withPersonOption(next));
    }
  } catch {
    /* a thinner record, never a failed call */
  }
}

/** The agent asked a question with options and the person picked one: that is the option they ended with. */
export function noteAnswer(store: Store, sessionId: string, response: unknown): void {
  try {
    const last = store.listV3({ sessionId, source: "live" }).filter((r) => r.choices && r.context === "askuserquestion").pop();
    if (!last) return;
    const answers = obj(obj(response).answers);
    const picked = Object.values(answers).find((v): v is string => typeof v === "string");
    if (!picked) return;
    const norm = (s: string): string => s.replace(/\(recommended\)/i, "").trim().toLowerCase();
    const person = last.choices!.offered.find((o) => norm(o) === norm(picked)) ?? "other";
    store.upsertV3({ ...last, choices: { ...last.choices!, person }, strength: { ...last.strength, words: firmWord(picked) } });
  } catch {
    /* best effort */
  }
}

/** Tools that finish the moment they are allowed, so the time to the result is the time to answer. */
const INSTANT = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "apply_patch"]);
const PERMISSION_WINDOW_MS = 30 * 60_000;

export interface PermissionAnswer {
  ts: string;
  tool: string;
  /** "Bash: git add", as the permission log keeps it. */
  what?: string;
  outcome: "accepted" | "rejected" | "undone";
  repo?: string;
  agent?: string;
  auto?: boolean;
}

/** What you answered at a permission prompt, put on the call it was about. */
export function notePermission(store: Store, p: PermissionAnswer): void {
  try {
    if (p.auto && p.outcome === "accepted") return;
    const since = new Date(Date.parse(p.ts) - PERMISSION_WINDOW_MS).toISOString();
    const words = p.what?.replace(/^[\w.]+: /, "") ?? "";
    const shell = p.tool === "Bash" || p.tool === "Shell";
    const match = store
      .listV3({ source: "live", since })
      .filter((r) => r.event === "pre_tool" && r.ts <= p.ts && r.agent === (p.agent ?? "claude_code") && (!p.repo || r.repo === p.repo) && r.choices !== undefined)
      .filter((r) => (shell ? r.context.startsWith(`ran: ${words}`) : r.context.includes(words) || r.context === p.tool.toLowerCase()))
      .pop();
    if (!match) return;
    const seconds = Math.max(0, Math.round((Date.parse(p.ts) - Date.parse(match.ts)) / 1000));
    const rejected = p.outcome !== "accepted";
    // A command that ran also spent time running, so only a quick one says anything about the answer.
    const timed = rejected || INSTANT.has(p.tool) || seconds <= 10;
    const strength = timed ? { answerSeconds: seconds, ...(seconds <= 10 ? { pace: "immediate" as const } : seconds >= 60 ? { pace: "hesitated" as const } : {}) } : {};
    const next: V3Record = { ...match, strength: { ...match.strength, ...strength }, ...(rejected ? { choice: "check" } : {}) };
    store.upsertV3(rejected ? withPersonOption(next, "", true) : { ...next, choices: { ...match.choices!, person: match.choices!.agent } });
  } catch {
    /* best effort */
  }
}
