/** Puts the user's past turns into the v3 table: decision records for the model, and labelled turns for pre-review. Idempotent. */
import type { Store } from "../daemon/store.js";
import type { SessionHistory } from "../ingest/episodes.js";
import { historyRecords, saveHistory } from "./history.js";
import { estimateOffline, examplesFromHistory, toRecord, type Estimate } from "./prereview.js";

export const ESTIMATE_KEY = "v3_prereview_estimate";

export function seedV3(store: Pick<Store, "upsertV3" | "setKv">, history: SessionHistory[]): { decisions: number; turns: number; estimate: Estimate } {
  const decisions = saveHistory(store, historyRecords(history));
  const examples = examplesFromHistory(history);
  for (const x of examples) store.upsertV3(toRecord(x, "history"));
  const estimate = estimateOffline(examples);
  store.setKv(ESTIMATE_KEY, JSON.stringify(estimate));
  return { decisions, turns: examples.length, estimate };
}

const pct = (x: number | null): string => (x === null ? "n/a" : `${Math.round(x * 100)}%`);

export function estimateLines(e: Estimate): string[] {
  const verdict = e.verdict === "useful" ? "useful" : e.verdict === "not_useful_yet" ? "not useful yet" : "not enough data";
  return [
    "  Pre-review, offline ESTIMATE (past turns that changed files; what it would have flagged before hand-off)",
    `    turns: ${e.n.train} to learn from, ${e.n.test} to test; you edited or rejected ${pct(e.reworkRate.test)} of the test turns`,
    `    flagged ${e.flagged}, of which reworked ${e.caught}: precision ${pct(e.precision)} (random flagging: ${pct(e.randomPrecision)}), recall ${pct(e.recall)}`,
    `    verdict: ${verdict}. ${e.note}`,
  ];
}
