/**
 * Examples to label in a burst (`personify review --teach <kind>`): past decisions of that kind from
 * your own sessions, as the redacted one-liners already stored.
 *
 * Each answer is scored against a guess made without that example (or any copy of it), so teaching can't
 * flatter the kind: it only counts as right where the rest of your history already pointed there.
 */
import type { Store } from "../daemon/store.js";
import { withPersonOption } from "../persona/situation.js";
import { factsOf } from "../persona/conditions.js";
import { buildModel, predict } from "./model.js";
import { BINARY, loadRecords, OPT_CHECK, OPT_PROCEED, SOURCE_WEIGHT, type V3Record } from "./record.js";
import { REVIEW_STAMP } from "./review.js";
import type { DecisionKind } from "./taxonomy.js";

type Records = Pick<Store, "listV3" | "listDecisions" | "listWork" | "listLabels">;

const NOTHING_TO_SHOW = /^(predicted:|pre-review:|new prompt$|session (start|context)|re-anchor|context compaction$|finished$|stopped the agent)/;

function usable(r: V3Record, kind: DecisionKind): boolean {
  if (r.kind !== kind || (r.source !== "history" && r.source !== "live") || r.features.prereview || r.condition) return false;
  // Already counted as an example.
  if (r.source === "live" && r.pCheck !== undefined && r.choice !== undefined) return false;
  const what = r.context.replace(/^(ran|edited|wrote|deleted|asked judge): /, "").trim();
  return what.length >= 4 && !NOTHING_TO_SHOW.test(r.context);
}

/** Newest first, the same thing once. */
export function teachable(records: V3Record[], kind: DecisionKind): V3Record[] {
  const seen = new Set<string>(records.filter((r) => r.kind === kind && r.source === "review").map((r) => r.context));
  return records
    .filter((r) => usable(r, kind))
    .sort((a, b) => b.ts.localeCompare(a.ts) || a.id.localeCompare(b.id))
    .filter((r) => !seen.has(r.context) && Boolean(seen.add(r.context)));
}

export const teachableCount = (store: Records, kind: DecisionKind): number => teachable(loadRecords(store), kind).length;

export interface Card {
  record: V3Record;
  /** Held out: from everything except the cards themselves. */
  pCheck: number;
  unsure: boolean;
}

export function teachCards(store: Records, kind: DecisionKind, limit: number): Card[] {
  const all = loadRecords(store);
  const picked = teachable(all, kind).slice(0, limit);
  const contexts = new Set(picked.map((r) => r.context));
  const model = buildModel(all.filter((r) => !(r.kind === kind && contexts.has(r.context))));
  return picked.map((record) => {
    const p = predict(model, { kind, ...(record.repo ? { repo: record.repo } : {}), context: record.context, ts: record.ts, facts: factsOf(record.situation) });
    return { record, pCheck: Math.round(p.pCheck * 1000) / 1000, unsure: p.abstain };
  });
}

/** Saves your answer as a review of that past decision. */
export function saveTaught(store: Pick<Store, "upsertV3" | "setKv">, card: Card, goAhead: boolean, now: Date = new Date()): V3Record {
  const choice = goAhead ? OPT_PROCEED : OPT_CHECK;
  const { outcome: _o, shadow: _s, reason: _r, n: _n, ...rest } = card.record;
  const next: V3Record = withPersonOption({
    ...rest,
    options: BINARY,
    choice,
    source: "review",
    weight: SOURCE_WEIGHT.review,
    pCheck: card.pCheck,
    unsure: card.unsure,
    features: { ...card.record.features, taught: 1 },
    reviewedAt: now.toISOString(),
    verdict: (card.pCheck >= 0.5) === (choice === OPT_CHECK) ? "right" : "wrong",
  });
  store.upsertV3(next);
  store.setKv(REVIEW_STAMP, `${now.toISOString()}-${Math.random().toString(36).slice(2, 6)}`);
  return next;
}
