/**
 * "It depends on…" is an answer. Their words are read here, on this machine, for the few things a
 * situation already knows (do tests exist, prototype or production, how big the change is, a deadline,
 * whether they are away). What matches becomes a feature the model splits that kind of decision on;
 * what doesn't is kept as written.
 */
import { redactSummary } from "../ingest/decisions.js";
import { COND_FEATURES, type Condition, type CondFeature, type Situation } from "./types.js";

export const DEPENDS_QUESTION = 'On what? (e.g. "whether tests exist", "if it\'s a prototype")';

const MATCHERS: Record<CondFeature, RegExp> = {
  tests: /\b(tests?|tested|testing|test coverage|specs?)\b/i,
  stage: /\b(prototype|prototyping|production|prod|throwaway|throw-away|spike|poc|proof of concept|demo|experiment(al)?|side project|real users|customers?|live site|ship(ped|ping)? to users)\b/i,
  size: /\b(small|big|large|tiny|huge|size|how (much|many)|lines?|files?|one-liner|diff)\b/i,
  deadline: /\b(deadline|urgent|asap|rush(ed)?|time pressure|in a hurry|due|launch day|end of day|eod)\b/i,
  away: /\b(away|afk|asleep|watching|at (my|the) (desk|computer)|i'?m (there|around|here|present)|unattended|overnight|not looking)\b/i,
};

export const matchFeatures = (text: string): CondFeature[] => COND_FEATURES.filter((f) => MATCHERS[f].test(text));

/** A condition from their words, or undefined for an empty answer. */
export function parseCondition(text: string, at: string, from: Condition["from"] = "answer"): Condition | undefined {
  const t = text.trim();
  if (!t) return undefined;
  return { features: matchFeatures(t), text: redactSummary(t, 200), at, from };
}

/** A reason that says "if", "when", "unless"… and names something a situation knows carries a condition. */
export function conditionInReason(reason: string, at: string): Condition | undefined {
  const m = /\b(if|when|unless|only|until|while|because there (are|is) no|depends)\b.*/i.exec(reason);
  if (!m) return undefined;
  const features = matchFeatures(m[0]);
  return features.length ? { features, text: redactSummary(reason, 200), at, from: "reason" } : undefined;
}

/** The feature values of one situation. A value nobody knows is left out, and then changes nothing. */
export type Facts = Partial<Record<CondFeature, string>>;

export function factsOf(s: Partial<Situation> | undefined): Facts {
  if (!s) return {};
  const yes = (b: boolean): string => (b ? "yes" : "no");
  return {
    ...(typeof s.testsExist === "boolean" ? { tests: yes(s.testsExist) } : {}),
    ...(s.stage && s.stage !== "unknown" ? { stage: s.stage } : {}),
    ...(typeof s.pendingFiles === "number" ? { size: s.pendingFiles >= 4 || (s.pendingLines ?? 0) > 100 ? "large" : "small" } : {}),
    ...(typeof s.deadline === "boolean" ? { deadline: yes(s.deadline) } : {}),
    ...(typeof s.away === "boolean" ? { away: yes(s.away) } : {}),
  };
}

const WORDS: Record<CondFeature, string> = { tests: "whether tests exist", stage: "prototype or production", size: "how big the change is", deadline: "a deadline", away: "whether you're there" };
export const conditionWords = (f: CondFeature): string => WORDS[f];
