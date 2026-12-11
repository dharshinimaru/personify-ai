/**
 * Judging the work: P(the user edits or rejects this turn's changes).
 *
 *   score   the local model, given the size and paths of the change, the user's rules and what they
 *           did before to changes in the same folders, blended with that record (same blend as the
 *           per-action prior), then calibrated on earlier turns.
 *   acts    only when the user turned it on after it was ready, the calibrated score is high, and
 *           there is something of theirs to point at: a folder they have sent back before.
 */
import type { Rule } from "../../shared/schema.js";
import type { ScoringEngine } from "../../daemon/localScoring.js";
import { PRIOR_K } from "../../daemon/actionPrior.js";
import { MAX_ECE, promotionStatus, PROMOTION, type PermissionRecord, type TypeStatus } from "../../daemon/autoAnswer.js";
import { gatesFor, trustLevel } from "../../daemon/trust.js";
import { brier, ece, HierarchicalCalibrator } from "../../core/calibration/index.js";
import type { Store } from "../../daemon/store.js";
import { redactSummary } from "../../ingest/decisions.js";
import { folderPattern, patternsOf } from "../../ingest/workLabels.js";
import { isRewrite, pathOfProposed } from "../../ingest/rewrites.js";
import { EXTRA_WEIGHT, type ExtraLabel, type WorkChange, type WorkRecord } from "./workTypes.js";

export const WORK_KEY = "work_check";
/** Times the user sent back changes in a folder before that alone is something to quote. */
export const MIN_SENT_BACK = 3;
const CALIBRATION_WINDOW = 300;
const CAL = { user: "local", domain: `coding:${WORK_KEY}`, question_type: "noul" } as const;

export const sentBack = (r: Pick<WorkRecord, "label">): boolean => r.label === "edit" || r.label === "reject";

// ─── the record per folder ─────────────────────────────────────────────

export interface Evidence {
  repo?: string;
  files: string[];
  bad: boolean;
  weight: number;
  /** A quiz answer: it moves the estimate, but is never quoted or enough to act on. */
  quiz?: boolean;
}

export function evidenceFrom(records: WorkRecord[], labels: ExtraLabel[] = []): Evidence[] {
  // A turn Personify sent back was changed by that: it says nothing about what the user would have done.
  const out: Evidence[] = records.filter((r) => r.label && !r.auto).map((r) => ({ ...(r.repo ? { repo: r.repo } : {}), files: r.files, bad: sentBack(r), weight: 1 }));
  for (const l of labels) {
    if (l.kind !== "work" || l.yes === undefined || !l.files?.length) continue;
    out.push({ ...(l.repo ? { repo: l.repo } : {}), files: l.files, bad: l.yes, weight: EXTRA_WEIGHT, ...(l.source === "quiz" ? { quiz: true } : {}) });
  }
  return out;
}

export interface PathRecord {
  pattern: string;
  /** Weighted counts. */
  n: number;
  bad: number;
}

export interface WorkPrior {
  /** Smoothed share sent back, and how much stands behind it. */
  p: number;
  n: number;
  /** The folder the user sends back most among those touched, counted without quiz answers; absent with no record. */
  worst?: PathRecord;
}

export function workPrior(change: Pick<WorkChange, "files">, repo: string | undefined, evidence: Evidence[]): WorkPrior {
  const here = repo ? evidence.filter((e) => e.repo === repo) : evidence;
  const recordsOf = (from: Evidence[]): PathRecord[] =>
    patternsOf(change.files).map((pattern) => {
      const touching = from.filter((e) => e.files.some((f) => folderPattern(f) === pattern));
      return { pattern, n: touching.reduce((n, e) => n + e.weight, 0), bad: touching.reduce((n, e) => n + (e.bad ? e.weight : 0), 0) };
    });
  const rate = (r: { n: number; bad: number }): number => (r.bad + 1) / (r.n + 2);
  const worstOf = (rs: PathRecord[]): PathRecord | undefined => rs.filter((r) => r.n >= 2).sort((a, b) => rate(b) - rate(a) || b.n - a.n)[0];
  const trained = worstOf(recordsOf(here));
  const worst = worstOf(recordsOf(here.filter((e) => !e.quiz)));
  if (trained) return { p: rate(trained), n: trained.n, ...(worst ? { worst } : {}) };
  const overall = { n: here.reduce((n, e) => n + e.weight, 0), bad: here.reduce((n, e) => n + (e.bad ? e.weight : 0), 0) };
  // The user's overall rate is weak evidence about one folder: cap how much it counts.
  return { p: rate(overall), n: Math.min(overall.n, PRIOR_K) };
}

export const mayActOnWork = (prior: WorkPrior): boolean => (prior.worst?.bad ?? 0) >= MIN_SENT_BACK;

const times = (r: PathRecord): string => `${Math.round(r.bad)} of ${Math.round(r.n)}`;

/** What the model is told about the change. Paths and sizes, never content. */
export function workState(change: WorkChange, prior: WorkPrior): Record<string, unknown> {
  return {
    event: "agent_change",
    files: change.files.slice(0, 8).map((f) => redactSummary(f, 80)),
    file_count: change.files.length,
    chars_written: change.added,
    chars_replaced: change.removed,
    files_written_whole: change.created,
    touches_tests: change.files.some((f) => /(^|\/)(tests?|__tests__)\/|\.(test|spec)\./.test(f)),
    ...(prior.worst ? { past: `sent back ${times(prior.worst)} earlier changes in ${prior.worst.pattern}` } : {}),
  };
}

export const WORK_QUESTION = "Will this person edit or reject this change?";

/** Throws when the model is unusable; the caller then does nothing. */
export async function scoreWork(engine: ScoringEngine, change: WorkChange, prior: WorkPrior, rules: Rule[] = [], state: Record<string, unknown> = workState(change, prior)): Promise<number> {
  const out = await engine.score({
    domain: "coding",
    state,
    questions: { rework: { type: "noul", instructions: WORK_QUESTION } },
    userState: rules.length
      ? { user: "local", domain: "coding", preferences: rules.slice(0, 8).map((r) => ({ text: r.text, support: 3, contradictions: 0, verified: true })), recent_decision_ids: [], stated_goals: [], updated_at: new Date().toISOString() }
      : null,
  });
  const model = out.rework;
  if (!model || model.type !== "noul") throw new Error("no probability for the change");
  const w = prior.n / (prior.n + PRIOR_K);
  return Math.min(0.99, Math.max(0.01, w * prior.p + (1 - w) * model.p));
}

/** Rewrites recorded in history decisions, as evidence, for installs with no work records yet. */
export function evidenceFromRewrites(store: Pick<Store, "listDecisions">): Evidence[] {
  return store.listDecisions().filter(isRewrite).flatMap((d) => (d.proposed ? [{ ...(d.context.repo ? { repo: d.context.repo } : {}), files: [pathOfProposed(d.proposed)], bad: true, weight: 1 }] : []));
}

export function workEvidence(store: Store): Evidence[] {
  const records = store.listWork();
  const base = evidenceFrom(records, store.listLabels("pr_review").concat(store.listLabels("quiz")));
  // Without work records, rewrites alone would read as "always sent back": use them only then.
  return records.length ? base : [...base, ...evidenceFromRewrites(store)];
}

// ─── calibration and readiness ─────────────────────────────────────────

const teaches = (r: WorkRecord): boolean => !!r.label && r.raw !== undefined && (!r.auto || !!r.reversed);
/** For a turn it sent back, only a reversal says anything: sending it back was wrong. */
const outcomeOf = (r: WorkRecord): boolean => !r.reversed && sentBack(r);

export async function workCalibrator(records: WorkRecord[]): Promise<HierarchicalCalibrator> {
  const c = new HierarchicalCalibrator();
  for (const r of records.filter(teaches).slice(-CALIBRATION_WINDOW)) await c.observe(CAL, { type: "noul", p: r.raw! }, outcomeOf(r));
  return c;
}

export const observeWork = (c: HierarchicalCalibrator, raw: number, bad: boolean): Promise<unknown> => c.observe(CAL, { type: "noul", p: raw }, bad);

export async function applyWork(c: HierarchicalCalibrator, raw: number): Promise<number> {
  const { answer } = await c.calibrate(CAL, { type: "noul", p: Math.min(0.99, Math.max(0.01, raw)) });
  return (answer as { value: number }).value;
}

export interface WorkStatus extends TypeStatus {
  brier: number | null;
  ece: number | null;
}

/** "accepted" here = sending it back would have been right. */
const asPermission = (r: WorkRecord): PermissionRecord => ({
  ts: r.ts,
  type: "scope",
  tool: WORK_KEY,
  p: r.p!,
  threshold: r.threshold ?? 0.9,
  ...(r.held ? { held: true } : {}),
  outcome: r.auto ? (r.reversed ? "undone" : "accepted") : sentBack(r) ? "accepted" : "rejected",
  live: r.live,
  ...(r.auto ? { auto: true } : {}),
  ...(r.mode ? { mode: r.mode } : {}),
});

/** Misses among the newest `n` watched turns it would have sent back. */
export const recentWorkMisses = (store: Pick<Store, "listWork">, n: number): number =>
  store
    .listWork()
    .filter((r) => r.label && !r.live && !r.held && r.p !== undefined && r.p >= (r.threshold ?? 0.9))
    .slice(-n)
    .filter((r) => !sentBack(r)).length;

/** The same gates as every other behaviour, including calibration error under the limit. */
export function workStatus(store: Store, repo?: string): WorkStatus {
  const level = trustLevel(store, "scope", repo);
  const labelled = store.listWork(repo ? { repo } : {}).filter((r) => r.label && r.p !== undefined);
  const s = promotionStatus(labelled.map(asPermission), "scope", gatesFor(level), false);
  const window = labelled.filter((r) => !r.live).slice(-PROMOTION.window);
  const ps = window.map((r) => r.p!);
  const ys = window.map((r) => (sentBack(r) ? 1 : 0));
  const e = ece(ps, ys);
  const missing = [...s.missing];
  if (e !== null && e >= MAX_ECE) missing.push(`calibration error ${e.toFixed(3)} (needs under ${MAX_ECE})`);
  if (level === "always_me") missing.push("you set this to always ask you");
  return { ...s, missing, ready: missing.length === 0, brier: brier(ps, ys), ece: e };
}

export function workMode(store: Store, repo?: string): "shadow" | "auto" {
  if (trustLevel(store, "scope", repo) === "always_me") return "shadow";
  const modes = store.listBehaviourModes().filter((m) => m.name === WORK_KEY);
  return (repo ? modes.find((m) => m.repo === repo) : undefined)?.mode ?? modes.find((m) => m.repo === "")?.mode ?? "shadow";
}

export function workReason(name: string, prior: WorkPrior, rules: Rule[]): string {
  const w = prior.worst!;
  const who = name === "the user" ? "The user" : name;
  const quoted = rules.slice(0, 2).map((r) => redactSummary(r.text, 140)).join("; ");
  const then = quoted ? ` Their rule${rules.length > 1 ? "s" : ""}: ${quoted}.` : "";
  return `Personify: ${who === "The user" ? "the user" : who} usually rewrites or sends back changes to ${w.pattern} (${times(w)} so far).${then} Check your change against that, fix what you would expect to be changed, then finish.`;
}
