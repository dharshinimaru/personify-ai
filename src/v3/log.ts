/**
 * `personify log`: every call made for you in a session. What the agent was about to do (redacted), what
 * Personify did, how sure it was, and why. The ones worth a look are on top. The same text is written to
 * a file in the data folder when the session ends.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "../daemon/store.js";
import type { V3Record } from "./record.js";
import { loadSession } from "./session.js";
import { listLines } from "../ui/log.js";
import { isCall } from "../ui/actions.js";

/** Calls made for the user in one session (history and quiz rows are not calls). */
export const callsOf = (store: Pick<Store, "listV3">, sessionId: string): V3Record[] => store.listV3({ sessionId }).filter((r) => r.outcome !== undefined);

/** The newest session that has calls, optionally one with something still unreviewed. */
export function lastSession(store: Pick<Store, "listV3">, unreviewed = false): string | undefined {
  const all = store.listV3().filter((r) => r.outcome !== undefined && r.sessionId && (!unreviewed || needsLook(r)));
  return all.at(-1)?.sessionId;
}

export const needsLook = (r: V3Record): boolean => r.worth === true && r.verdict === undefined && !r.condition;

const doubt = (r: V3Record): number => (r.unsure ? 1 : 0) + (1 - (r.confidence ?? 1));

/** Worth a look first, most uncertain first; then everything else in order. */
export function ordered(calls: V3Record[]): { worth: V3Record[]; rest: V3Record[] } {
  const worth = calls.filter((r) => r.worth).sort((a, b) => doubt(b) - doubt(a) || a.ts.localeCompare(b.ts));
  return { worth, rest: calls.filter((r) => !r.worth) };
}

export const headlineFor = (calls: V3Record[]): string => {
  const real = calls.filter(isCall);
  const k = real.filter(needsLook).length;
  return `While you were away: ${real.length} call${real.length === 1 ? "" : "s"}, ${k} worth a look.`;
};

export function logLines(store: Pick<Store, "listV3" | "getKv" | "setKv" | "upsertV3">, sessionId: string, opts: { now?: Date; all?: boolean } = {}): string[] {
  const calls = callsOf(store, sessionId);
  if (calls.length === 0) return ["No calls recorded for that session."];
  const routine = loadSession(store, sessionId).routine;
  const repo = calls.find((c) => c.repo)?.repo;
  const lines = [headlineFor(calls), `Session ${sessionId}${repo ? ` in ${repo}` : ""}`, "", ...listLines(store, calls, opts)];
  if (routine) lines.push("", `  Plus ${routine} read or search step${routine === 1 ? "" : "s"} that needed no call.`);
  return lines;
}

export const summaryDir = (dir: string): string => join(dir, "sessions");
const safe = (id: string): string => id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);

export const summaryFile = (dir: string, sessionId: string): string => join(summaryDir(dir), `${safe(sessionId)}.txt`);

/** At session end: the file. Never throws. */
export function endSession(store: Store, dir: string, sessionId: string): string | undefined {
  try {
    const calls = callsOf(store, sessionId);
    // A session where nothing was ever decided (opened and closed) says nothing.
    if (!calls.some((c) => c.event === "pre_tool" || c.event === "stop")) return undefined;
    mkdirSync(summaryDir(dir), { recursive: true, mode: 0o700 });
    const file = summaryFile(dir, sessionId);
    writeFileSync(file, `${logLines(store, sessionId).join("\n")}\n`, { mode: 0o600 });
    return file;
  } catch {
    return undefined;
  }
}
