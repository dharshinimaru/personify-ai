/**
 * The notifications about learning: one daily digest, one "ready" per kind, one per pause. Each is sent
 * at most once and respects the desktop setting. Never throws and never delays a hook.
 */
import type { Notifier } from "../daemon/escalate.js";
import type { Store } from "../daemon/store.js";
import { agreed, callsSince, startOfDay, toCheck } from "./actions.js";
import { autoOnEnabled } from "../v3/autonomy.js";
import { autoTurnOn, excluded } from "./autoOn.js";
import { kindRows } from "./kinds.js";
import { pausedNote } from "./paused.js";
import { plural, UI } from "./words.js";

/** The digest goes with the first session that ends from this local hour on. */
export const DIGEST_HOUR = 18;

export const NOTIFY_TITLE = "Personify";

const desktopOn = (store: Pick<Store, "getSettings">): boolean => store.getSettings("local")?.escalation.desktop !== false;
const send = (notifier: Notifier, body: string): void => void notifier.desktop(NOTIFY_TITLE, body).catch(() => undefined);
const dayOf = (d: Date): string => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

/** "Today: 41 calls. It agreed with you 39 times. 2 to check: personify review." Nothing on a quiet day. */
export function digestText(store: Pick<Store, "listV3">, now: Date): string | undefined {
  const calls = callsSince(store, startOfDay(now));
  if (!calls.length) return undefined;
  const same = calls.filter((r) => agreed(r) === true).length;
  const waiting = toCheck(store, now).length;
  return [`Today: ${plural(calls.length, "call")}.`, ...(calls.some((r) => agreed(r) !== undefined) ? [`It agreed with you ${plural(same, "time")}.`] : []), ...(waiting ? [`${waiting} to check: personify review.`] : [])].join(" ");
}

export function dailyDigest(store: Store, notifier: Notifier, now: Date = new Date()): void {
  try {
    if (now.getHours() < DIGEST_HOUR || store.getKv("ui:digest") === dayOf(now) || !desktopOn(store)) return;
    const text = digestText(store, now);
    if (!text) return;
    store.setKv("ui:digest", dayOf(now));
    send(notifier, text);
  } catch {
    /* a notification must never cost the hook */
  }
}

/**
 * Switches on what has earned it and says so; says once that a kind paused, or (when it waits for you)
 * became ready.
 */
export function announceKinds(store: Store, dir: string, notifier: Notifier, now: Date = new Date()): void {
  try {
    const news = autoTurnOn(store, dir, now);
    if (!desktopOn(store)) return;
    for (const n of news) send(notifier, n.text);
    for (const row of kindRows(store, dir)) {
      const pausedKey = `ui:paused-told:${row.ui}`;
      if (row.state === "Paused") {
        const note = pausedNote(store, row.ui);
        const stamp = note?.at ?? "drift";
        if (store.getKv(pausedKey) !== stamp) {
          store.setKv(pausedKey, stamp);
          send(notifier, `${row.label} paused: ${note?.why ?? "it stopped matching what you do"}. It's back to asking you.`);
        }
        continue;
      }
      if (store.getKv(pausedKey)) store.setKv(pausedKey, "");
      const readyKey = `ui:ready-told:${row.ui}`;
      if (row.state !== "Ready" || store.getKv(readyKey)) continue;
      // It switches itself on, unless it is one of those that wait for you.
      if (autoOnEnabled(store) && !excluded(store, row.ui)) continue;
      store.setKv(readyKey, "1");
      send(notifier, `${row.label} is ready: ${row.detail}. Turn on: personify on ${UI[row.ui].names[0]}`);
    }
  } catch {
    /* a notification must never cost the hook */
  }
}
