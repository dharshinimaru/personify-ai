/**
 * Showing that it is there: one line when a session starts, one when the agent finishes, and the small
 * file the status line reads. Nothing here is ever put into the agent's context.
 */
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "../daemon/store.js";
import { CACHE_FILE, dayOf, type Counts, type StatusCache } from "../statusline/line.js";
import type { AgentName } from "../shared/schema.js";
import { initAt } from "../v3/autonomy.js";
import { callsSince, startOfDay } from "./actions.js";
import { kindRows } from "./kinds.js";
import { sessionTally, tallyOf, type Tally } from "./tally.js";
import { plural } from "./words.js";

export const LAST_SEEN = "ui:last-seen";
/** A heartbeat with nothing about the work in it, for repos you paused. */
export const HEARD = "ui:heard";
const KEEP_SESSIONS = 20;
/** Show the end line again after this many more steps, even if nothing was held. */
const AGAIN_AFTER = 20;

export interface Seen {
  at: string;
  agent: AgentName;
  repo?: string;
}

export function lastSeen(store: Pick<Store, "getKv">): Seen | undefined {
  try {
    const v = store.getKv(LAST_SEEN);
    return v ? (JSON.parse(v) as Seen) : undefined;
  } catch {
    return undefined;
  }
}

/** How many kinds are on, and how many only suggest. */
function modes(store: Store, dir: string): { on: number; suggesting: number } {
  const rows = kindRows(store, dir).filter((r) => r.state === "On");
  return { on: rows.filter((r) => !r.suggests).length, suggesting: rows.filter((r) => r.suggests).length };
}

const counts = (t: Tally): Counts => ({ checked: t.checked, held: t.held, steered: t.steered, sent: t.sent });

const previous = new Map<string, StatusCache>();

/** Records that a call arrived, and refreshes what the status line shows. Never throws. */
export function noteCall(store: Store, dir: string, seen: Seen, sessionId: string, now: Date = new Date()): void {
  try {
    store.setKv(LAST_SEEN, JSON.stringify(seen));
    // Nothing shows a status line before `init`, so nothing is written for one.
    if (initAt(store) === undefined) return;
    const sessions = previous.get(dir)?.sessions ?? {};
    delete sessions[sessionId];
    sessions[sessionId] = counts(sessionTally(store, sessionId));
    for (const id of Object.keys(sessions).slice(0, -KEEP_SESSIONS)) delete sessions[id];
    const m = modes(store, dir);
    const cache: StatusCache = { pid: process.pid, on: m.on + m.suggesting > 0, day: dayOf(now), today: counts(tallyOf(callsSince(store, startOfDay(now)))), sessions };
    previous.set(dir, cache);
    writeCache(dir, cache);
  } catch {
    // never in the agent's way
  }
}

export function writeCache(dir: string, cache: StatusCache): void {
  const tmp = join(dir, `.${CACHE_FILE}.${process.pid}`);
  writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 });
  renameSync(tmp, join(dir, CACHE_FILE));
}

/** The first line of a session. Only after `init`. */
export function startLine(store: Store, dir: string): string | undefined {
  if (initAt(store) === undefined) return undefined;
  const { on, suggesting } = modes(store, dir);
  const doing = [on ? `on for ${plural(on, "kind")}` : "", suggesting ? `suggesting on ${plural(suggesting, "kind")}` : ""].filter(Boolean).join(", ") || "learning how you decide";
  const lines = store.getSettings()?.redLines.length ?? 0;
  return `Personify is on for this session: ${doing} · ${plural(lines, "red line")} active.`;
}

export function summaryWords(t: Tally, acting: boolean): string {
  const parts = [`Personify: checked ${plural(t.checked, "step")}`, acting ? `agreed with you ${t.agreed}` : `would have agreed with you ${t.agreed} of ${t.checked}`];
  if (t.held) parts.push(`held ${t.held}`);
  if (t.steered) parts.push(`steered ${t.steered}`);
  if (t.sent) parts.push(`sent back ${t.sent}`);
  parts.push("details: personify audit");
  return parts.join(" · ");
}

/**
 * Said when the agent finishes: the first time, then only when it held, steered or sent something back
 * since, or a good many steps went by. (Claude Code shows nothing at session end itself.)
 */
export function endLine(store: Store, dir: string, sessionId: string): string | undefined {
  if (initAt(store) === undefined) return undefined;
  const t = sessionTally(store, sessionId);
  if (!t.checked) return undefined;
  const key = `ui:end-line:${sessionId}`;
  const sig = `${t.held}/${t.steered}/${t.sent}`;
  const [before, at] = (store.getKv(key) ?? "").split(" ");
  if (before === sig && t.checked - Number(at) < AGAIN_AFTER) return undefined;
  store.setKv(key, `${sig} ${t.checked}`);
  const m = modes(store, dir);
  return summaryWords(t, m.on + m.suggesting > 0);
}
