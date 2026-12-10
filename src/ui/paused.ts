/** A kind that was just switched off by what you did: said so until it is switched on or off again. */
import type { Store } from "../daemon/store.js";
import type { UiKind } from "./words.js";

export interface Pause {
  at: string;
  why: string;
}

const pauseKey = (ui: UiKind): string => `ui:paused:${ui}`;

export function markPaused(store: Pick<Store, "setKv">, ui: UiKind, why: string, now: Date = new Date()): void {
  try {
    store.setKv(pauseKey(ui), JSON.stringify({ at: now.toISOString(), why }));
  } catch {
    /* a note must never cost the hook */
  }
}

export const clearPaused = (store: Pick<Store, "setKv">, ui: UiKind): void => store.setKv(pauseKey(ui), "");

export function pausedNote(store: Pick<Store, "getKv">, ui: UiKind): Pause | undefined {
  try {
    const raw = store.getKv(pauseKey(ui));
    return raw ? (JSON.parse(raw) as Pause) : undefined;
  } catch {
    return undefined;
  }
}
