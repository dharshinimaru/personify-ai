/**
 * The new behaviours and the names their trust is tracked under. They are separate from the
 * permission-prompt types on purpose: turning on one never turns on another.
 *
 *   done_ness               block a "done" you'd object to
 *   question:<category>     answer the agent's question as you
 *   objection:<category>    stop work you'd reject, before it happens
 */
import type { BehaviourKind, DecisionType } from "../../shared/schema.js";

export const QUESTION_CATEGORIES = ["library_choice", "scope", "file_placement", "ask_or_proceed"] as const;
export const OBJECTION_CATEGORIES = ["scope", "file_placement", "library_choice"] as const;

export const behaviourKey = (behaviour: BehaviourKind, category: DecisionType): string => (behaviour === "done" ? "done_ness" : `${behaviour}:${category}`);

export const BEHAVIOUR_KEYS: string[] = [
  "done_ness",
  ...QUESTION_CATEGORIES.map((c) => `question:${c}`),
  ...OBJECTION_CATEGORIES.map((c) => `objection:${c}`),
];

export function parseBehaviourKey(name: string): { behaviour: BehaviourKind; category: DecisionType } | null {
  if (!BEHAVIOUR_KEYS.includes(name)) return null;
  if (name === "done_ness") return { behaviour: "done", category: "done_ness" };
  const [behaviour, category] = name.split(":") as [BehaviourKind, DecisionType];
  return { behaviour, category };
}

const CATEGORY_WORDS: Record<string, string> = {
  library_choice: "library choices",
  scope: "scope",
  file_placement: "file placement",
  ask_or_proceed: "ask-or-proceed",
};

export function keyLabel(name: string): string {
  const k = parseBehaviourKey(name);
  if (!k) return name;
  if (k.behaviour === "done") return "done check";
  return `${k.behaviour === "question" ? "answering" : "catching"}: ${CATEGORY_WORDS[k.category] ?? k.category}`;
}
