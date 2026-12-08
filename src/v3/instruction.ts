import { DECISION_KINDS } from "./taxonomy.js";

/** The standing instruction about the `judge` tool, every kind named. Two lines. */
export const JUDGE_KINDS_LINE = `kinds: ${DECISION_KINDS.join(", ")}`;
export const judgeInstruction = (): string[] => [
  "Whenever you choose between options (scope, approach, a risky step, a dependency, tests, docs, naming, file placement, git, when to report back, when you're done), call the personify `judge` tool if you have it.",
  `Give it kind + situation (one sentence, no code). ${JUDGE_KINDS_LINE}. act = go ahead, ask = ask them, hold = not without them.`,
];
