/**
 * `personify audit`: how much of each signal your history actually holds. Read-only: it works on a
 * copy of the database and changes nothing. Prints counts only, never text.
 */
import { existsSync } from "node:fs";
import { openSnapshotStore } from "../daemon/store.js";
import { readRecords } from "../daemon/autoAnswer.js";
import { extractDecisionsBySession, looksLikeQuestion, matchOption, YES } from "../ingest/decisions.js";
import { objectionGroup } from "../engine/groups.js";
import { META_PATTERNS, metaFeedback, objectsToWork } from "../engine/feedback.js";
import type { Episode, SessionHistory } from "../ingest/episodes.js";
import type { Decision } from "../shared/schema.js";
import { loadHistory, parseHistoryTurns } from "./history.js";
import { USER_ID } from "./init.js";
import type { CliEnv } from "./env.js";

export const LOW_DATA = 30;

export interface AuditRow {
  signal: string;
  count: number;
  /** Share of sessions with at least one, 0..1. null when the signal isn't per session. */
  sessions: number | null;
  /** True when the count is a labelled-example count below LOW_DATA. */
  low: boolean;
  note?: string;
}

export interface AuditResult {
  sessions: number;
  rows: AuditRow[];
  medianGapMinutes: number | null;
  metaMatches: Record<string, number>;
}

/** The turn did some work and ended with a claim, not a question. */
export function isDoneClaim(e: Episode): boolean {
  return e.actions.length > 0 && !isStopQuestion(e);
}

export function isStopQuestion(e: Episode): boolean {
  return e.finalText.trim() !== "" && /\?[\s"'`)\]*_]*$/.test(e.finalText.trimEnd());
}

/** Can the user's answer to a plain-text question be read from the next message? */
export function recoverableAnswer(next: string | undefined, options: string[]): boolean {
  if (!next) return false;
  if (options.length >= 2) return matchOption(next, options) !== undefined || (YES.test(next) && next.trim().length <= 60);
  return next.trim().length <= 200;
}

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export function auditHistory(history: SessionHistory[], decisionsBySession: Map<string, Decision[]>): AuditResult {
  const total = history.length;
  const count = new Map<string, { n: number; sessions: Set<string> }>();
  const add = (signal: string, sessionId: string, n = 1): void => {
    if (n === 0) return;
    const c = count.get(signal) ?? { n: 0, sessions: new Set<string>() };
    c.n += n;
    c.sessions.add(sessionId);
    count.set(signal, c);
  };
  const gaps: number[] = [];
  const metaMatches: Record<string, number> = Object.fromEntries(META_PATTERNS.map(([, p]) => [p, 0]));

  for (const [sessionId, decisions] of decisionsBySession) {
    for (const d of decisions) {
      if (d.signal !== "correction" && d.signal !== "revert" && d.signal !== "edit") continue;
      const group = objectionGroup(d);
      if (group === "none") continue;
      add(`${d.signal} (${group})`, sessionId);
    }
  }

  for (const s of history) {
    const id = s.sessionId;
    for (const e of s.episodes) {
      if (isDoneClaim(e)) {
        add("done claims", id);
        if (e.next !== undefined) {
          add("done claims with a next message", id);
          if (objectsToWork(e.next)) add("done claims then a result objection", id);
        }
      }
      for (const a of e.asks) {
        add("AskUserQuestion calls", id);
        if (a.answers.length > 0) add("AskUserQuestion answered (recoverable)", id);
      }
      if (isStopQuestion(e) && looksLikeQuestion(e.finalText)) {
        add("plain-text agent questions", id);
        if (recoverableAnswer(e.next, [])) add("plain-text questions with a recoverable answer", id);
      }
      const meta = e.next === undefined ? undefined : metaFeedback(e.next);
      if (meta) {
        metaMatches[meta.pattern]!++;
        add(`autonomy feedback: ${meta.kind.replace("_", " ")}`, id);
      }
    }
    for (let i = 1; i < s.userTimes.length; i++) {
      const g = (Date.parse(s.userTimes[i]!) - Date.parse(s.userTimes[i - 1]!)) / 60_000;
      if (Number.isFinite(g) && g >= 0) gaps.push(g);
    }
    add("user edits after an agent edit (same file)", id, s.userEditedAfterAgent);
  }

  const order = [
    "correction (action)", "correction (result)", "revert (action)", "revert (result)", "edit (action)", "edit (result)",
    "done claims", "done claims with a next message", "done claims then a result objection",
    "AskUserQuestion calls", "AskUserQuestion answered (recoverable)",
    "plain-text agent questions", "plain-text questions with a recoverable answer",
    "autonomy feedback: more autonomy", "autonomy feedback: less autonomy",
    "user edits after an agent edit (same file)",
  ];
  const rows: AuditRow[] = order.map((signal) => {
    const c = count.get(signal);
    const n = c?.n ?? 0;
    return { signal, count: n, sessions: total ? (c?.sessions.size ?? 0) / total : null, low: n < LOW_DATA };
  });
  return { sessions: total, rows, medianGapMinutes: median(gaps), metaMatches };
}

export function renderAudit(r: AuditResult, extra: string[] = []): string[] {
  const lines = ["personify audit (read-only)", "", `  Sessions read: ${r.sessions}`, "", `  ${"signal".padEnd(46)} ${"count".padStart(6)}  ${"% of sessions".padStart(13)}`];
  for (const row of r.rows) {
    const pct = row.sessions === null ? "n/a" : `${Math.round(row.sessions * 100)}%`;
    lines.push(`  ${row.signal.padEnd(46)} ${String(row.count).padStart(6)}  ${pct.padStart(13)}${row.low ? "  low data" : ""}`);
  }
  lines.push("", `  Median gap between your messages: ${r.medianGapMinutes === null ? "n/a" : `${r.medianGapMinutes.toFixed(1)} minutes`}`);
  lines.push("", "  Autonomy phrases looked for (matches):");
  for (const [p, n] of Object.entries(r.metaMatches)) lines.push(`    ${p.padEnd(28)} ${n}`);
  lines.push(...extra);
  return lines;
}

export async function auditCommand(env: CliEnv): Promise<{ code: number; lines: string[] }> {
  if (!existsSync(env.dbPath)) return { code: 1, lines: ["Nothing learned yet. Run `personify init` first (audit only reads repos you included there)."] };
  const store = openSnapshotStore(env.dbPath);
  try {
    const included = store.getSettings(USER_ID)?.includedRepos ?? [];
    const history = await loadHistory(env, included);
    const decisions = await decisionsFor(env, included);
    const result = auditHistory(history, decisions);

    const records = readRecords(env.personifyDir);
    const live = records.filter((r) => r.source !== "replay");
    const extra = [
      "",
      "  Live logs:",
      `    permission records   ${live.length} (${live.filter((r) => r.outcome !== "accepted").length} refused or undone), ${records.length - live.length} replayed`,
      `    behaviour records    ${store.listBehaviour().length}`,
      `    turns with feedback  ${store.listTurnFeedback().length}`,
    ];
    return { code: 0, lines: renderAudit(result, extra) };
  } finally {
    store.close();
  }
}

/** Extractor decisions grouped by session, from the same consented transcripts. */
async function decisionsFor(env: CliEnv, included: string[]): Promise<Map<string, Decision[]>> {
  const out = new Map<string, Decision[]>();
  for await (const turns of parseHistoryTurns(env, included)) {
    for (const s of extractDecisionsBySession(turns, { userId: "local" })) out.set(s.sessionId, [...(out.get(s.sessionId) ?? []), ...s.decisions]);
  }
  return out;
}
