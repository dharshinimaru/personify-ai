/**
 * The local model's raw P(check) for a situation. Local only (Ollama on this machine); a throw means
 * "no opinion" and the caller uses the history prior alone.
 */
import type { ScoringEngine } from "../daemon/localScoring.js";
import { CHOICE_QUESTION } from "../engine/behaviour/choice.js";
import { redactSummary } from "../ingest/decisions.js";
import type { Rule } from "../shared/schema.js";
import type { Situation } from "./model.js";
import { KIND_HELP } from "./taxonomy.js";

export async function localP(engine: ScoringEngine, s: Situation, rules: Rule[] = []): Promise<number> {
  const out = await engine.score({
    domain: "coding",
    state: { event: "agent_choice", kind: s.kind, about: KIND_HELP[s.kind], agent_did: redactSummary(s.context, 200), ...(s.repo ? { repo: s.repo } : {}) },
    questions: { pushback: { type: "noul", instructions: CHOICE_QUESTION } },
    userState: rules.length
      ? { user: "local", domain: "coding", preferences: rules.slice(0, 8).map((r) => ({ text: r.text, support: 3, contradictions: 0, verified: true })), recent_decision_ids: [], stated_goals: [], updated_at: new Date().toISOString() }
      : null,
  });
  const m = out.pushback;
  if (!m || m.type !== "noul") throw new Error("no probability");
  return Math.min(0.99, Math.max(0.01, m.p));
}
