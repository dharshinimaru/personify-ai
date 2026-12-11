/**
 * Answer the agent's question as the user: which option would they pick?
 *
 * The score is the local model's weights blended with how the user answered similar questions before
 * (same blend as the per-action prior). Anything touching credentials, red lines, deletion, money,
 * messages, external services or extra work is never answered, whatever the score.
 */
import type { Rule } from "../../shared/schema.js";
import type { ScoringEngine } from "../../daemon/localScoring.js";
import { PRIOR_K } from "../../daemon/actionPrior.js";
import { classify, redactSummary } from "../../ingest/decisions.js";
import { EXTRA_WEIGHT } from "./workTypes.js";
import type { Store } from "../../daemon/store.js";
import type { AgentQuestion } from "./questionGuard.js";

export * from "./questionGuard.js";

// ─── past answers ──────────────────────────────────────────────────────

export interface PastAnswer {
  category: string;
  repo?: string;
  options: string[];
  proposed?: string;
  chosen: string;
  /** Below 1 for answers not given live (the setup quiz). Default 1. */
  weight?: number;
}

/** The user's own earlier answers: from scanned history and from live questions. */
export function pastAnswers(store: Store): PastAnswer[] {
  const out: PastAnswer[] = [];
  for (const d of store.listDecisions()) {
    if (d.source !== "history" || !d.chosen) continue;
    const isChoice = d.options.length >= 2;
    const isGoAhead = d.options.length === 0 && (d.signal === "answer" || (d.signal === "accept" && d.chosen === d.proposed));
    if (!isChoice && !isGoAhead) continue;
    const chosen = isChoice ? d.chosen : d.chosen === "no" ? "no" : d.signal === "accept" ? "yes" : "";
    if (!chosen) continue;
    out.push({
      category: d.type === "done_ness" ? "ask_or_proceed" : d.type,
      ...(d.context.repo ? { repo: d.context.repo } : {}),
      options: isChoice ? d.options : ["yes", "no"],
      proposed: isChoice ? d.proposed : "yes",
      chosen,
    });
  }
  for (const r of store.listBehaviour({ behaviour: "question" })) {
    if (!r.answer || !r.options || r.source === "replay") continue;
    out.push({ category: r.category, ...(r.repo ? { repo: r.repo } : {}), options: r.options, ...(r.options[0] === "yes" ? { proposed: "yes" } : {}), chosen: r.answer });
  }
  for (const l of store.listLabels("quiz")) {
    if (l.kind !== "question" || !l.chosen || l.chosen === "depends" || !l.options) continue;
    const category = classify(l.subject, ...l.options);
    out.push({ category: category === "done_ness" || category === "destructive" ? "ask_or_proceed" : category, ...(l.repo ? { repo: l.repo } : {}), options: l.options, ...(l.proposed ? { proposed: l.proposed } : {}), chosen: l.chosen, weight: EXTRA_WEIGHT });
  }
  return out;
}

const words = (s: string): Set<string> => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
export function similarLabel(a: string, b: string): boolean {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return false;
  let n = 0;
  for (const w of x) if (y.has(w)) n++;
  return n / (x.size + y.size - n) >= 0.5;
}

export interface OptionPrior {
  dist: Record<string, number>;
  /** Similar cases behind it. */
  n: number;
  /** For each option, what the history says, in words. */
  evidence: Record<string, string>;
}

const total = (xs: PastAnswer[]): number => xs.reduce((n, p) => n + (p.weight ?? 1), 0);

export function optionPrior(q: AgentQuestion, category: string, repo: string | undefined, past: PastAnswer[]): OptionPrior {
  let similar = past.filter((p) => p.category === category);
  const local = similar.filter((p) => repo && p.repo === repo);
  if (local.length >= 3) similar = local;

  const yesNo = q.options.length === 2 && q.options[0] === "yes";
  const byLabel = q.options.map((o) => {
    // "yes"/"no" are the same words in every question; only their rate as the suggestion means anything.
    const offered = yesNo ? [] : similar.filter((p) => p.options.some((x) => similarLabel(x, o)));
    return { o, n: total(offered), k: total(offered.filter((p) => similarLabel(p.chosen, o))) };
  });
  const evidence: Record<string, string> = {};
  const dist: Record<string, number> = {};
  const seen = Math.max(0, ...byLabel.map((x) => x.n));
  if (seen >= 2) {
    for (const x of byLabel) {
      dist[x.o] = (x.k + 1) / (x.n + 2);
      if (x.n > 0) evidence[x.o] = `chose "${x.o}" in ${x.k} of ${x.n} similar cases`;
    }
  } else {
    const suggested = similar.filter((p) => p.proposed);
    const k = total(suggested.filter((p) => similarLabel(p.chosen, p.proposed!)));
    const n = total(suggested);
    const r = (k + 1) / (n + 2);
    for (const o of q.options) {
      dist[o] = o === q.proposed ? r : (1 - r) / (q.options.length - 1);
      if (n > 0) evidence[o] = o === q.proposed ? `took the suggested option in ${k} of ${n} similar cases` : `turned down the suggested option in ${n - k} of ${n} similar cases`;
    }
    normalize(dist);
    return { dist, n, evidence };
  }
  normalize(dist);
  return { dist, n: seen, evidence };
}

function normalize(d: Record<string, number>): void {
  const sum = Object.values(d).reduce((a, b) => a + b, 0);
  if (sum > 0) for (const k of Object.keys(d)) d[k] = d[k]! / sum;
}

export interface QuestionScore {
  choice: string;
  /** Before calibration. */
  raw: number;
  n: number;
  evidence?: string;
}

/** The model's own weight on each option, before any history is blended in. Throws when it is unusable. */
export async function modelOptionWeights(engine: ScoringEngine, q: AgentQuestion, rules: Rule[] = []): Promise<Record<string, number>> {
  const out = await engine.score({
    domain: "coding",
    state: { event: "agent_question", question: redactSummary(q.text, 300), ...(q.proposed ? { agent_suggests: q.proposed } : {}) },
    questions: { pick: { type: "choice", options: q.options, instructions: "Which option would this person pick?" } },
    userState: rules.length
      ? { user: "local", domain: "coding", preferences: rules.slice(0, 8).map((r) => ({ text: r.text, support: 3, contradictions: 0, verified: true })), recent_decision_ids: [], stated_goals: [], updated_at: new Date().toISOString() }
      : null,
  });
  const model = out.pick;
  if (!model || model.type !== "choice") throw new Error("no choice distribution");
  return model.distribution;
}

/** Throws when the model is unusable; the caller then leaves the question to the user. */
export async function scoreQuestion(
  engine: ScoringEngine,
  q: AgentQuestion,
  category: string,
  repo: string | undefined,
  past: PastAnswer[],
  rules: Rule[] = [],
): Promise<QuestionScore> {
  const model = { distribution: await modelOptionWeights(engine, q, rules) };
  const prior = optionPrior(q, category, repo, past);
  const w = prior.n / (prior.n + PRIOR_K);
  let choice = q.options[0]!;
  let raw = -1;
  for (const o of q.options) {
    const p = w * (prior.dist[o] ?? 0) + (1 - w) * (model.distribution[o] ?? 0);
    if (p > raw) [choice, raw] = [o, p];
  }
  return { choice, raw, n: prior.n, ...(prior.evidence[choice] ? { evidence: prior.evidence[choice] } : {}) };
}

export function answerReason(name: string, answers: { question: string; choice: string; evidence?: string }[]): string {
  const who = name === "the user" ? "The user" : name;
  const parts = answers.map((a) => {
    const picked = a.choice === "yes" ? "Yes, go ahead" : a.choice === "no" ? "No, don't" : a.choice;
    const about = answers.length > 1 ? `"${redactSummary(a.question, 80)}" → ` : "";
    return `${about}${picked}.${a.evidence ? ` ${who} ${a.evidence}.` : ""}`;
  });
  return `Personify: answering as ${name}: ${parts.join(" ")} Continue with that; don't ask this again.`;
}
