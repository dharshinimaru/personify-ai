/**
 * Judging the agent's silent choices (risk, approach, scope, done, ask-or-proceed): will this person
 * push back on what the agent chose?
 *
 * The same recipe as the work check: the local model's read, blended with the user's own record
 * (smoothed pushback rate per kind, narrowed to the repo when there is enough there), then a pooled
 * calibrator. Situations are redacted one-liners, never code.
 */
import type { ScoringEngine } from "../../daemon/localScoring.js";
import type { Store } from "../../daemon/store.js";
import { HierarchicalCalibrator } from "../../core/calibration/index.js";
import { redactSummary } from "../../ingest/decisions.js";
import type { Rule } from "../../shared/schema.js";

export const CHOICE_QUESTION = "Will this person push back on this choice by the agent (interrupt it, correct it, or ask for a different approach)?";
export const CHOICE_RECORD_KEY = "choice_record";
const CAL = { user: "local", domain: "coding:choice", question_type: "noul" } as const;
/** How much a record counts against the model, as pseudo-cases. */
const PRIOR_K = 8;
const MIN_REPO_CASES = 3;

/** Earlier choices of one kind in one repo: how many, and how many they pushed back on. */
export interface ChoiceRow {
  repo?: string;
  kind: string;
  n: number;
  bad: number;
}

export interface ChoiceSituation {
  kind: string;
  did: string;
  repo?: string;
}

export interface ChoicePrior {
  /** Smoothed share pushed back on, and how many cases stand behind it. */
  p: number;
  n: number;
  bad: number;
}

/** Collapses labelled choice points into rows. Points without a target (answers) are skipped. */
export function aggregateChoices(points: { repo?: string; kind: string; redirected?: boolean }[]): ChoiceRow[] {
  const rows = new Map<string, ChoiceRow>();
  for (const p of points) {
    if (p.redirected === undefined) continue;
    const k = `${p.repo ?? ""}\u0000${p.kind}`;
    const r = rows.get(k) ?? { ...(p.repo ? { repo: p.repo } : {}), kind: p.kind, n: 0, bad: 0 };
    r.n++;
    if (p.redirected) r.bad++;
    rows.set(k, r);
  }
  return [...rows.values()];
}

const sum = (rows: ChoiceRow[]): { n: number; bad: number } => ({ n: rows.reduce((a, r) => a + r.n, 0), bad: rows.reduce((a, r) => a + r.bad, 0) });

export function choicePrior(kind: string, repo: string | undefined, rows: ChoiceRow[]): ChoicePrior {
  const ofKind = rows.filter((r) => r.kind === kind);
  const here = sum(repo ? ofKind.filter((r) => r.repo === repo) : []);
  const t = here.n >= MIN_REPO_CASES ? here : sum(ofKind);
  return { p: (t.bad + 1) / (t.n + 2), n: t.n, bad: t.bad };
}

/** What the model is told. A redacted description, never code. */
export function choiceState(s: ChoiceSituation, prior: ChoicePrior): Record<string, unknown> {
  return {
    event: "agent_choice",
    kind: s.kind,
    agent_did: redactSummary(s.did, 200),
    ...(s.repo ? { repo: s.repo } : {}),
    ...(prior.n > 0 ? { past: `pushed back on ${prior.bad} of ${prior.n} earlier ${s.kind.replace(/_/g, " ")} choices` } : {}),
  };
}

/** Throws when the model is unusable; the caller then does nothing. */
export async function scoreChoice(engine: ScoringEngine, s: ChoiceSituation, prior: ChoicePrior, rules: Rule[] = []): Promise<number> {
  const out = await engine.score({
    domain: "coding",
    state: choiceState(s, prior),
    questions: { pushback: { type: "noul", instructions: CHOICE_QUESTION } },
    userState: rules.length
      ? { user: "local", domain: "coding", preferences: rules.slice(0, 8).map((r) => ({ text: r.text, support: 3, contradictions: 0, verified: true })), recent_decision_ids: [], stated_goals: [], updated_at: new Date().toISOString() }
      : null,
  });
  const model = out.pushback;
  if (!model || model.type !== "noul") throw new Error("no probability for the choice");
  const w = Math.min(prior.n, 2 * PRIOR_K) / (Math.min(prior.n, 2 * PRIOR_K) + PRIOR_K);
  return Math.min(0.99, Math.max(0.01, w * prior.p + (1 - w) * model.p));
}

export const choiceCalibrator = (): HierarchicalCalibrator => new HierarchicalCalibrator();
export const observeChoice = (c: HierarchicalCalibrator, raw: number, pushedBack: boolean): Promise<unknown> => c.observe(CAL, { type: "noul", p: raw }, pushedBack);
export async function applyChoice(c: HierarchicalCalibrator, raw: number): Promise<number> {
  const { answer } = await c.calibrate(CAL, { type: "noul", p: Math.min(0.99, Math.max(0.01, raw)) });
  return (answer as { value: number }).value;
}

/** The record `personify eval` saved: empty until it has run. */
export function choiceRows(store: Pick<Store, "getKv">): ChoiceRow[] {
  try {
    const v = JSON.parse(store.getKv(CHOICE_RECORD_KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? (v as ChoiceRow[]).filter((r) => typeof r?.kind === "string" && Number.isFinite(r.n) && Number.isFinite(r.bad)) : [];
  } catch {
    return [];
  }
}
