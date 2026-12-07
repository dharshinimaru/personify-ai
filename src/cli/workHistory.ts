/** Keeps the record of past turns that changed files, for the rework line and the work check. */
import type { Store } from "../daemon/store.js";
import type { SessionHistory } from "../ingest/episodes.js";
import { workFromHistory } from "../ingest/workLabels.js";

/** Live records are never touched; a score already given to a history turn is kept. */
export function saveWorkHistory(store: Store, history: SessionHistory[]): number {
  let n = 0;
  for (const r of workFromHistory(history)) {
    const before = store.getWork(r.id);
    store.upsertWork({ ...r, ...(before?.p !== undefined ? { p: before.p, raw: before.raw!, threshold: before.threshold!, ...(before.held ? { held: true } : {}) } : {}) });
    n++;
  }
  return n;
}
