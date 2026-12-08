/**
 * What the user said in so many words beats what the model predicts. The prompt is read here, reduced to
 * a few flags, and thrown away. A flagged concern is never raised by pre-review for that turn.
 */
import type { FeatureName } from "./prereview.js";

const RULES: [FeatureName, RegExp][] = [
  ["rename not asked for", /\b(rename|renaming|move|mv)\b/i],
  ["uncommitted changes", /\b(do ?n'?t|do not|no need to|never|without) (git )?commit|leave (it|them|everything|the changes) uncommitted\b/i],
  ["no end-to-end run", /\b(do ?n'?t|do not|no need to|without) (run|running|test|testing|execut)/i],
  ["new dependency", /\b(install|add (a |the )?(dependency|package|library)|npm i\b|pip install|use the \w+ (library|package|sdk))/i],
  ["docs not updated", /\b(do ?n'?t|do not|no need to|skip|without) (update |write |touch )?(the )?(docs?|readme|documentation)/i],
  ["scope creep", /\b(everything|all (of )?(the|them|files)|across the (repo|codebase|project)|whole (repo|codebase|project)|entire|rewrite|overhaul|build the (whole|full))\b/i],
  ["size", /\b(everything|whole (repo|codebase|project)|entire|rewrite|overhaul|build the (whole|full))\b/i],
  ["TODO left", /\b(leave|add|stub|with) (a |some )?todos?\b/i],
];

export function explicitAllowances(prompt: unknown): FeatureName[] {
  if (typeof prompt !== "string") return [];
  return RULES.filter(([, re]) => re.test(prompt)).map(([f]) => f);
}
