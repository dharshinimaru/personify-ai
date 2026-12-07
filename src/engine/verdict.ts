/**
 * Structured view of what the user actually did with a Decision. Pure.
 *
 *  - verdict kind: the user accepted or rejected the agent's proposed action; for rejects,
 *    `instead` is the (already redacted) short text of what they wanted, when we know it.
 *  - choice kind: a multiple-choice question (>= 2 options); `chosen` is the option label.
 */
import type { Decision } from "../shared/schema.js";

export type Verdict = "accept" | "reject";

export type ActualOutcome =
  | { kind: "verdict"; verdict: Verdict; instead?: string }
  | { kind: "choice"; chosen: string };

/** Placeholders the extractor stores when the user's actual alternative is unknown. */
const PLACEHOLDERS = new Set(["interrupted", "reject", "no", "new instruction", "rewritten"]);

function insteadOf(chosen: string | undefined): string | undefined {
  const c = chosen?.trim();
  if (!c || PLACEHOLDERS.has(c.toLowerCase())) return undefined;
  return c;
}

export function actualOutcome(d: Pick<Decision, "signal" | "options" | "chosen">): ActualOutcome {
  if (d.signal === "accept") return { kind: "verdict", verdict: "accept" };
  if (d.signal === "answer" && d.options.length >= 2) {
    return { kind: "choice", chosen: d.chosen ?? "" };
  }
  const instead = insteadOf(d.chosen);
  return { kind: "verdict", verdict: "reject", ...(instead ? { instead } : {}) };
}

/** Fallback helper: derive a verdict from a stored-vocabulary choice. */
export function predictedVerdict(choice: string, proposed?: string): Verdict {
  const c = choice.toLowerCase().trim();
  if (proposed !== undefined && c === proposed.toLowerCase().trim()) return "accept";
  if (/^(accept|yes|ok|okay|proceed|approve)$/.test(c)) return "accept";
  return "reject";
}
