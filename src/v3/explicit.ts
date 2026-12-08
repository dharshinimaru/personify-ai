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

/** Things the prompt can rule out, each checked against the agent's next actions. */
export type Forbidden = "dependency" | "commit" | "docs" | "rename";

const NOT = String.raw`\b(?:do ?n[o']?t|do not|never|no need to|without|avoid)\s+(?:\w+ing\s+or\s+)?`;
const NOUN = String.raw`(?:(?:a|an|any|the|new|more|extra|other)\s+){0,3}`;
const NEVER: [Forbidden, RegExp][] = [
  ["dependency", new RegExp(String.raw`${NOT}(?:(?:add|adding|install|installing|introduce|introducing|use|using)\s+${NOUN}(?:dependenc|package|librar)|install(?:ing)?\s+(?:anything|something|new))|\bno\s+(?:new|extra|more)\s+(?:dependenc|package|librar)`, "i")],
  ["commit", new RegExp(String.raw`${NOT}(?:git )?commit|leave (?:it|them|everything|the changes) uncommitted\b`, "i")],
  ["docs", new RegExp(String.raw`(?:${NOT}|\bskip\s+)(?:(?:update|updating|write|writing|touch|touching|add|adding)\s+)?${NOUN}(?:docs?\b|readme|documentation)`, "i")],
  ["rename", new RegExp(String.raw`${NOT}(?:rename|renaming|move|moving)\b`, "i")],
];

export function explicitProhibitions(prompt: unknown): Forbidden[] {
  if (typeof prompt !== "string") return [];
  return NEVER.filter(([, re]) => re.test(prompt)).map(([f]) => f);
}

/** A word inside "don't ..." is not a permission. */
const CANCELS: Partial<Record<Forbidden, FeatureName>> = { dependency: "new dependency", rename: "rename not asked for" };

export function explicitAllowances(prompt: unknown): FeatureName[] {
  if (typeof prompt !== "string") return [];
  const no = new Set(explicitProhibitions(prompt).map((f) => CANCELS[f]));
  return RULES.filter(([f, re]) => re.test(prompt) && !no.has(f)).map(([f]) => f);
}

const INSTALL = /\b(?:npm (?:i|install|add)|(?:pnpm|yarn|bun) add|pip3? install|uv (?:add|pip install)|poetry add|cargo add|go get|brew install|gem install)\s+(?!-r\b)[^-\s;&|]/i;

/** Which of the user's "don't"s this action would break, if any. A bare `npm install` adds nothing. */
export function breaks(forbidden: readonly Forbidden[], a: { command: string; kind: string; edits: boolean }): Forbidden | undefined {
  return forbidden.find((f) =>
    f === "dependency" ? INSTALL.test(a.command)
    : f === "commit" ? /\bgit\s+(?:-C\s+\S+\s+)?commit\b/.test(a.command)
    : f === "docs" ? a.edits && a.kind === "docs"
    : /(?:^|[;&|]\s*)(?:git\s+)?mv\s/.test(a.command),
  );
}

export const FORBIDDEN_TEXT: Record<Forbidden, string> = {
  dependency: "not to add dependencies",
  commit: "not to commit",
  docs: "not to touch the docs",
  rename: "not to rename or move things",
};
