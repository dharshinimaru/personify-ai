/**
 * What a review (`personify review`, src/ui/review.ts) does with your answer. Each one is a "review" record, the heaviest there is; that kind is
 * recalibrated at once; the same correction three times becomes a rule you can confirm.
 */
import { createHash } from "node:crypto";
import type { Store } from "../daemon/store.js";
import { redactSummary } from "../ingest/decisions.js";
import type { Rule } from "../shared/schema.js";
import { buildModel, predict } from "./model.js";
import { loadRecords, OPT_CHECK, OPT_PROCEED, SOURCE_WEIGHT, type V3Record } from "./record.js";
import type { DecisionKind } from "./taxonomy.js";
import { labelOfKind } from "../ui/words.js";
import { kindAsType } from "./trust.js";
import { isForgotten } from "../engine/forgotten.js";
import { factsOf, parseCondition } from "../persona/conditions.js";
import type { Condition } from "../persona/types.js";
import { firmWord, withPersonOption } from "../persona/situation.js";

/** Bumped on every review so a running daemon rebuilds its model. */
export const REVIEW_STAMP = "v3_review_stamp";
export const RULE_AFTER = 3;

type Side = "proceed" | "check";

/** Stopped by their own red line, rule or instruction: not a guess, so there is nothing to teach. */
export const byTheirRule = (r: V3Record): boolean => r.pCheck === undefined && /^(red line|blocked:|you said)/.test(r.reason ?? "");

/** Which side Personify took: did it let this through, or stop to have it checked? */
export function sideTaken(r: V3Record): Side {
  if (r.outcome === "proceed") return "proceed";
  if (r.outcome === "pre_review") return (r.pCheck ?? 0) >= 0.5 ? "check" : "proceed";
  return "check";
}

const other = (s: Side): Side => (s === "proceed" ? "check" : "proceed");

export function applyReview(store: Pick<Store, "upsertV3" | "setKv">, r: V3Record, verdict: "right" | "wrong", alt?: { text: string; side?: string }): V3Record {
  const took = sideTaken(r);
  const choice = verdict === "right" ? took : (alt?.side ?? other(took));
  const words = alt?.text ? firmWord(alt.text) : undefined;
  const next: V3Record = withPersonOption({
    ...r,
    ...(words ? { strength: { ...r.strength, words } } : {}),
    source: "review",
    weight: SOURCE_WEIGHT.review,
    choice,
    verdict,
    reviewedAt: new Date().toISOString(),
    ...(verdict === "wrong" && alt?.text ? { alt: redactSummary(alt.text, 120) } : {}),
  });
  store.upsertV3(next);
  store.setKv(REVIEW_STAMP, `${new Date().toISOString()}-${Math.random().toString(36).slice(2, 6)}`);
  return next;
}

/** "It depends": no side to learn from, only what it turns on. Undefined when they said nothing. */
export function applyDepends(store: Pick<Store, "upsertV3" | "setKv">, r: V3Record, words: string, now: Date = new Date()): V3Record | undefined {
  const condition: Condition | undefined = parseCondition(words, now.toISOString());
  if (!condition) return undefined;
  const next: V3Record = { ...r, condition, reviewedAt: now.toISOString() };
  store.upsertV3(next);
  store.setKv(REVIEW_STAMP, `${now.toISOString()}-${Math.random().toString(36).slice(2, 6)}`);
  return next;
}

const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").replace(/[.!]+$/, "").trim();
export const ruleId = (kind: DecisionKind, repo: string | undefined, alt: string): string => `v3r-${createHash("sha1").update(`${kind}|${repo ?? ""}|${norm(alt)}`).digest("hex").slice(0, 12)}`;

const plain = (k: DecisionKind): string => labelOfKind(k).toLowerCase();

const GENERIC: Record<string, (kind: DecisionKind) => string> = {
  "just go ahead": (k) => `For ${plain(k)}, don't hold back or ask: go ahead.`,
  "take the smaller option": (k) => `For ${plain(k)}, take the smaller option.`,
  "ask me first": (k) => `Ask before deciding on ${plain(k)}.`,
  "don't do it": (k) => `Don't make ${plain(k)} changes unasked.`,
};

/** The same correction (kind, repo, what you'd have done) RULE_AFTER times, with no rule for it yet. */
export function candidateRule(store: Pick<Store, "listV3" | "listRules" | "getKv">, r: V3Record, now = new Date()): Rule | undefined {
  if (r.verdict !== "wrong" || !r.alt) return undefined;
  const same = store.listV3({ kind: r.kind, source: "review" }).filter((x) => x.verdict === "wrong" && x.alt && norm(x.alt) === norm(r.alt!) && x.repo === r.repo);
  if (same.length < RULE_AFTER) return undefined;
  const id = ruleId(r.kind, r.repo, r.alt);
  if (store.listRules().some((x) => x.id === id)) return undefined;
  const generic = GENERIC[norm(r.alt)];
  const text = generic ? generic(r.kind) : `For ${plain(r.kind)}: ${r.alt}`;
  const scope = r.repo ? { kind: "repo" as const, repo: r.repo } : { kind: "global" as const };
  // You deleted this one before: don't offer it again.
  if (isForgotten(store, { id, text, scope })) return undefined;
  return {
    id,
    text,
    decisionType: kindAsType(r.kind),
    scope,
    timesSeen: same.length,
    strength: r.repo ? "repo_specific" : "weak",
    lastSeen: now.toISOString(),
    sourceDecisionIds: same.map((x) => x.id),
    confirmedByUser: false,
    active: false,
  };
}

/** P(check) for the situation of `r`, from everything labelled now. */
export function recalibrated(store: Pick<Store, "listV3" | "listDecisions" | "listWork" | "listLabels">, r: V3Record): number {
  const model = buildModel(loadRecords(store));
  return predict(model, { kind: r.kind, ...(r.repo ? { repo: r.repo } : {}), context: r.context, facts: factsOf(r.situation) }).pCheck;
}
