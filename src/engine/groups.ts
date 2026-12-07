/**
 * Objection groups: what a rejected decision was an objection TO. Pure.
 *
 *  - 'none'   : the user did not reject (accepted, or answered a multiple-choice question).
 *  - 'action' : the user objected to an ACTION the agent was taking: an interrupt, a
 *               permission reject, or a credential-access escalation (red line on `proposed`).
 *               These are judged before/while the agent acts.
 *  - 'result' : every other reject (corrections, reverts, "no" to a question, ...). The user
 *               is reacting to what the agent produced or claimed, which is what the
 *               done check predicts.
 */
import type { Decision } from "../shared/schema.js";
import { matchRedLine } from "./redLines.js";
import { actualOutcome } from "./verdict.js";

export type ObjectionGroup = "action" | "result" | "none";

export function objectionGroup(d: Decision): ObjectionGroup {
  const o = actualOutcome(d);
  if (o.kind !== "verdict" || o.verdict !== "reject") return "none";
  const chosen = (d.chosen ?? "").trim().toLowerCase();
  if (chosen === "interrupted" || chosen === "reject" || d.signal === "edit") return "action";
  if (matchRedLine({ description: d.proposed ?? "" }).matched) return "action";
  return "result";
}

export function groupCounts(decisions: Decision[]): Record<ObjectionGroup, number> {
  const counts: Record<ObjectionGroup, number> = { action: 0, result: 0, none: 0 };
  for (const d of decisions) counts[objectionGroup(d)]++;
  return counts;
}
