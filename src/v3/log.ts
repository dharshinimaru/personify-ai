/**
 * `personify log`: every call made for you in a session. What the agent was about to do (redacted), what
 * Personify did, how sure it was, and why. The ones worth a look are on top. The same text is written to
 * a file in the data folder when the session ends, with one desktop notification carrying the headline.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Notifier } from "../daemon/escalate.js";
import type { Store } from "../daemon/store.js";
import type { V3Record } from "./record.js";
import { loadSession } from "./session.js";
import { KIND_LABEL } from "./taxonomy.js";

/** Calls made for the user in one session (history and quiz rows are not calls). */
export const callsOf = (store: Pick<Store, "listV3">, sessionId: string): V3Record[] => store.listV3({ sessionId }).filter((r) => r.outcome !== undefined);

/** The newest session that has calls, optionally one with something still unreviewed. */
export function lastSession(store: Pick<Store, "listV3">, unreviewed = false): string | undefined {
  const all = store.listV3().filter((r) => r.outcome !== undefined && r.sessionId && (!unreviewed || needsLook(r)));
  return all.at(-1)?.sessionId;
}

export const needsLook = (r: V3Record): boolean => r.worth === true && r.verdict === undefined;

const doubt = (r: V3Record): number => (r.unsure ? 1 : 0) + (1 - (r.confidence ?? 1));

/** Worth a look first, most uncertain first; then everything else in order. */
export function ordered(calls: V3Record[]): { worth: V3Record[]; rest: V3Record[] } {
  const worth = calls.filter((r) => r.worth).sort((a, b) => doubt(b) - doubt(a) || a.ts.localeCompare(b.ts));
  return { worth, rest: calls.filter((r) => !r.worth) };
}

export const headlineFor = (calls: V3Record[]): string => {
  const k = calls.filter(needsLook).length;
  return `While you were away: ${calls.length} call${calls.length === 1 ? "" : "s"}, ${k} worth a look.`;
};

const OUTCOME: Record<string, string> = { proceed: "proceed", steer: "steer", ask: "ask", hold: "hold", pre_review: "pre-review" };

export function callLine(r: V3Record): string {
  const sure = r.confidence === undefined ? "  --" : `${String(Math.round(r.confidence * 100)).padStart(3)}%`;
  const shadow = r.shadow ? " (watched only)" : "";
  const verdict = r.verdict ? ` [you: ${r.verdict}]` : "";
  return `  ${(OUTCOME[r.outcome ?? ""] ?? "").padEnd(10)} ${sure}  ${KIND_LABEL[r.kind]}: ${r.context}\n               ${r.reason ?? ""}${shadow}${verdict}`;
}

export function logLines(store: Pick<Store, "listV3" | "getKv">, sessionId: string): string[] {
  const calls = callsOf(store, sessionId);
  if (calls.length === 0) return ["No calls recorded for that session."];
  const { worth, rest } = ordered(calls);
  const routine = loadSession(store, sessionId).routine;
  const repo = calls.find((c) => c.repo)?.repo;
  const lines = [headlineFor(calls), `Session ${sessionId}${repo ? ` in ${repo}` : ""}`];
  if (worth.length) lines.push("", "Worth a look", ...worth.map(callLine));
  if (rest.length) lines.push("", "Everything else", ...rest.map(callLine));
  if (routine) lines.push("", `  Plus ${routine} read or search step${routine === 1 ? "" : "s"} that needed no call.`);
  lines.push("", "Tell it where it was wrong: personify review");
  return lines;
}

export const summaryDir = (dir: string): string => join(dir, "sessions");
const safe = (id: string): string => id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);

export const summaryFile = (dir: string, sessionId: string): string => join(summaryDir(dir), `${safe(sessionId)}.txt`);

/** At session end: the file, and one notification with the headline. Once per session. Never throws. */
export function endSession(store: Store, dir: string, sessionId: string, notifier: Notifier): string | undefined {
  try {
    const calls = callsOf(store, sessionId);
    // A session where nothing was ever decided (opened and closed) says nothing.
    if (!calls.some((c) => c.event === "pre_tool" || c.event === "stop")) return undefined;
    mkdirSync(summaryDir(dir), { recursive: true, mode: 0o700 });
    const file = summaryFile(dir, sessionId);
    writeFileSync(file, `${logLines(store, sessionId).join("\n")}\n`, { mode: 0o600 });
    const sent = `v3:notified:${sessionId}`;
    if (!store.getKv(sent) && store.getSettings()?.escalation.desktop !== false) {
      store.setKv(sent, "1");
      void notifier.desktop("personify", `${headlineFor(calls)} Run: personify log`).catch(() => undefined);
    }
    return file;
  } catch {
    return undefined;
  }
}
