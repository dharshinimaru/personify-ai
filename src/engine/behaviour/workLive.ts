/**
 * The work check, live. At a stop after a turn that changed files: record the change, score
 * P(edit or reject), and, only if the user turned it on, send the agent back once with their reason.
 * At their next message the turn is labelled by what they did.
 */
import { isAbsolute, join, relative } from "node:path";
import type { AgentEvent, Rule } from "../../shared/schema.js";
import type { Store } from "../../daemon/store.js";
import type { ScoringEngine } from "../../daemon/localScoring.js";
import { expandPatches } from "../../daemon/normalize/applyPatch.js";
import { selectInjectableRules } from "../doneCheck.js";
import { scopeContext } from "../repoScope.js";
import { isForbiddenPath } from "../../ingest/privacy/forbidden.js";
import { isUndo, objectsToWork } from "../feedback.js";
import { sizeOf, summarize, WORK_TOOLS } from "../../ingest/workLabels.js";
import { consented } from "../turnFeedback.js";
import { changedSince, isShellWrite, type GitFile, type GitSnapshot } from "../../ingest/gitTurns.js";
import { loadSession } from "../../v3/session.js";
import { suggests } from "../../v3/autonomy.js";
import { trustLevel } from "../../daemon/trust.js";
import { thresholdFor } from "./ledger.js";
import { markPaused } from "../../ui/paused.js";
import { applyWork, mayActOnWork, scoreWork, sentBack, WORK_KEY, workCalibrator, workEvidence, workMode, workPrior, workReason } from "./work.js";
import type { WorkChange, WorkRecord } from "./workTypes.js";

/**
 * What changed since the user's last prompt, from the stored (sanitized) events and, when the turn ran a
 * shell command that may write, from git against the snapshot taken at that prompt.
 */
export function turnChange(events: AgentEvent[], root: string, before?: GitSnapshot): { change: WorkChange; turn: string; gitFiles: GitFile[] } | undefined {
  let start = 0;
  let turn = "start";
  events.forEach((e, i) => {
    if (e.kind === "prompt_submit") [start, turn] = [i + 1, e.id];
  });
  const here = expandPatches(events.slice(start));
  const isEdit = (e: AgentEvent): boolean => !!e.tool && (WORK_TOOLS.has(e.tool.name) || e.kind === "file_edit");
  // A tool call shows up before and after it runs: count it once, and not at all if it failed.
  const after = here.filter((e) => (e.kind === "post_tool" || e.kind === "file_edit") && isEdit(e));
  const edits = after.length ? after.filter((e) => !e.toolFailed) : here.filter((e) => e.kind === "pre_tool" && isEdit(e));
  const files = new Set<string>();
  const created = new Set<string>();
  let added = 0;
  let removed = 0;
  for (const e of edits) {
    const input = e.tool!.input;
    const raw = input.file_path ?? input.path ?? input.notebook_path;
    if (typeof raw !== "string" || !raw) continue;
    const path = isAbsolute(raw) ? relative(root, raw) : raw;
    if (!path || path.startsWith("..") || isForbiddenPath(join(root, path)).forbidden) continue;
    const s = sizeOf(e.tool!.name, input);
    files.add(path);
    added += s.added;
    removed += s.removed;
    if (s.created) created.add(path);
  }
  const ranShell = here.some((e) => !!e.tool && isShellWrite(e.tool.name, e.tool.input.command));
  const gitFiles = before && ranShell ? changedSince(root, before) : [];
  for (const g of gitFiles) {
    if (files.has(g.path)) continue;
    files.add(g.path);
    added += g.added;
    removed += g.removed;
    if (g.created) created.add(g.path);
  }
  return files.size ? { change: { files: [...files].slice(0, 30), added, removed, created: created.size }, turn, gitFiles } : undefined;
}

/** Rules that may be quoted: about scope or placement, usable here; ones naming a touched folder first. */
function rulesFor(store: Store, repo: string | undefined, root: string, files: string[]): Rule[] {
  const all = store.listRules({ activeOnly: true });
  const scope = scopeContext(store, all, { ...(repo ? { repo } : {}), root });
  const usable = selectInjectableRules(all, repo, Number.MAX_SAFE_INTEGER, scope).filter((r) => r.decisionType === "scope" || r.decisionType === "file_placement");
  const folders = [...new Set(files.flatMap((f) => f.split("/").slice(0, -1)))].filter((s) => s.length > 2);
  const names = (r: Rule): boolean => folders.some((s) => r.text.includes(s));
  return [...usable].sort((a, b) => Number(names(b)) - Number(names(a))).slice(0, 8);
}

export interface WorkStop {
  record: WorkRecord;
  /** Resolves with the reason to send the agent back, or undefined. Only meaningful when `mayAct`. */
  verdict: Promise<string | undefined>;
  mayAct: boolean;
  /** Suggests only: what it finds is said to you, and nothing is sent back. */
  suggest?: boolean;
}

/** null when this turn changed nothing, or the repo was never included. */
export function openWork(
  store: Store,
  event: AgentEvent,
  input: Record<string, unknown>,
  root: string | undefined,
  engine: ScoringEngine | undefined,
  name: string,
  isQuestion: boolean,
  /** The experiment's off arm: only watch. */
  off = false,
): WorkStop | null {
  if (!consented(store, root)) return null;
  const found = turnChange(store.listEventsBySession(event.sessionId), root!, loadSession(store, event.sessionId).git);
  if (!found) return null;
  const { change, turn } = found;
  const id = `wk:live:${event.sessionId}:${turn}`;
  const before = store.getWork(id);
  const mode = workMode(store, event.repo);
  const record: WorkRecord = {
    ...before,
    id,
    sessionId: event.sessionId,
    ...(event.repo ? { repo: event.repo } : {}),
    ts: before?.ts ?? event.timestamp,
    ...change,
    summary: summarize(change),
    threshold: thresholdFor(store),
    live: before?.live || mode === "auto",
    ...(typeof input.permission_mode === "string" ? { mode: input.permission_mode.slice(0, 24) } : {}),
  };
  store.upsertWork(record);
  // Sent back once per turn, never on a question, and only Claude Code can be sent back.
  const suggest = mode !== "auto" && !off && suggests(store, WORK_KEY) && trustLevel(store, "scope", event.repo) !== "always_me";
  const mayAct = (mode === "auto" || suggest) && event.agent === "claude_code" && input.stop_hook_active !== true && !before?.auto && !isQuestion;
  if (!engine) return { record, mayAct: false, verdict: Promise.resolve(undefined) };

  const others = store.listWork().filter((r) => r.id !== id);
  const prior = workPrior(change, event.repo, workEvidence(store));
  const rules = rulesFor(store, event.repo, root!, change.files);
  const verdict = (async (): Promise<string | undefined> => {
    const raw = await scoreWork(engine, change, prior, rules);
    const p = await applyWork(await workCalibrator(others), raw);
    const held = !mayActOnWork(prior);
    const latest = store.getWork(id) ?? record;
    // After a block the turn keeps the score it was blocked on.
    if (!latest.auto) store.upsertWork({ ...latest, raw, p, held });
    if (!mayAct || held || p < record.threshold!) return undefined;
    if (!suggest) return workReason(name, prior, rules.slice(0, 2));
    const w = prior.worst!;
    return `Personify (suggestion): you often send back changes to ${w.pattern} (${Math.round(w.bad)} of ${Math.round(w.n)}).`;
  })();
  return { record, mayAct, verdict, ...(suggest ? { suggest } : {}) };
}

/** A suggestion was shown for this turn: what you do next was shaped by it, so it isn't scored. */
export function markSuggested(store: Store, id: string): void {
  const r = store.getWork(id);
  if (r) store.upsertWork({ ...r, live: true });
}

export function markSentBack(store: Store, id: string, reason: string): void {
  const r = store.getWork(id);
  if (r) store.upsertWork({ ...r, auto: true, reason });
}

/**
 * The user's next message. `rewritten` are the files they changed since the agent left them.
 * If they reverse a send-back, the check goes straight back to watching.
 */
export function labelWork(store: Store, sessionId: string, prompt: unknown, rewritten: string[]): boolean {
  if (typeof prompt !== "string" || !prompt.trim()) return false;
  let paused = false;
  for (const r of store.listWork({ sessionId })) {
    if (r.label || r.source === "history") continue;
    const undone = isUndo(prompt);
    const label = undone || objectsToWork(prompt) ? "reject" : r.files.some((f) => rewritten.includes(f)) ? "edit" : "accept";
    store.upsertWork({ ...r, label, ...(r.auto && undone ? { reversed: true } : {}) });
    if (r.auto && undone) {
      for (const m of store.listBehaviourModes().filter((m) => m.name === WORK_KEY && m.mode === "auto")) {
        store.setBehaviourMode(WORK_KEY, m.repo, "shadow");
        paused = true;
      }
      if (paused) markPaused(store, "scope", "you undid a change it sent back");
    }
  }
  return paused;
}

// ─── rework rate ───────────────────────────────────────────────────────

const DAY = 24 * 3_600_000;

export interface Rate {
  back: number;
  turns: number;
}

export interface Rework {
  /** The last 7 days. */
  week: Rate;
  /** The 4 weeks before that. */
  before: Rate;
  all: Rate;
}

const rateOf = (rs: WorkRecord[]): Rate => ({ back: rs.filter(sentBack).length, turns: rs.length });

export function rework(records: WorkRecord[], now: number = Date.now()): Rework {
  // A session watched live may also have been read from history: from the first live turn, live wins.
  const liveFrom = new Map<string, string>();
  for (const r of records) if (!r.source && (!liveFrom.has(r.sessionId) || r.ts < liveFrom.get(r.sessionId)!)) liveFrom.set(r.sessionId, r.ts);
  // History turns are stamped at their prompt and live ones at their stop, so allow for a long turn.
  const near = (r: WorkRecord): boolean => r.source === "history" && liveFrom.has(r.sessionId) && Date.parse(r.ts) >= Date.parse(liveFrom.get(r.sessionId)!) - 3_600_000;
  const labelled = records.filter((r) => r.label && !near(r));
  const age = (r: WorkRecord): number => now - Date.parse(r.ts);
  return {
    week: rateOf(labelled.filter((r) => age(r) < 7 * DAY)),
    before: rateOf(labelled.filter((r) => age(r) >= 7 * DAY && age(r) < 35 * DAY)),
    all: rateOf(labelled),
  };
}

const share = (r: Rate): string => `${Math.round((r.back / r.turns) * 100)}%`;
const counts = (r: Rate): string => `${r.back} of ${r.turns}`;

export function reworkLine(r: Rework): string {
  if (r.all.turns === 0) return "Rework: no agent turns that changed files measured yet (`personify eval` reads your history).";
  if (r.before.turns && r.week.turns) return `Rework: ${share(r.before)} of agent turns (the 4 weeks before; ${counts(r.before)}) → ${share(r.week)} this week (${counts(r.week)})`;
  if (r.before.turns) return `Rework: ${share(r.before)} of agent turns (the 4 weeks before this one; ${counts(r.before)}); none measured this week`;
  if (r.week.turns) return `Rework: ${share(r.week)} of agent turns this week (${counts(r.week)})`;
  return `Rework: ${share(r.all)} of agent turns (${counts(r.all)}, all older than 5 weeks)`;
}
