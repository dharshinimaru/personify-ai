/**
 * One record per decision, whatever its source. Free text is a redacted one-liner; never code or prompts.
 *
 * The model's target is binary and the same for every kind: given what the agent chose (or is about to),
 * does the user let it stand ("proceed") or want it checked, changed or asked about first ("check")?
 * Multi-option picks (the quiz) keep their options and pick, and are mapped onto the binary target for
 * the consult model.
 */
import type { AgentName } from "../shared/schema.js";
import type { ExtraLabel } from "../engine/behaviour/workTypes.js";
import type { ChoicePoint } from "../cli/choices.js";
import { CAUTIOUS } from "../cli/quizPredict.js";
import { redactSummary } from "../ingest/decisions.js";
import { kindOf, type DecisionKind } from "./taxonomy.js";

export type V3Source = "live" | "history" | "review" | "quiz" | "pr_review";
/** What the harness did about one call. */
export type V3Outcome = "proceed" | "steer" | "ask" | "hold" | "pre_review";

export const OPT_PROCEED = "proceed";
export const OPT_CHECK = "check";
export const BINARY: string[] = [OPT_PROCEED, OPT_CHECK];

/** review > live > history > pr_review > quiz. */
export const SOURCE_WEIGHT: Record<V3Source, number> = { review: 3, live: 2, history: 1, pr_review: 0.7, quiz: 0.5 };

export interface V3Record {
  id: string;
  kind: DecisionKind;
  repo?: string;
  sessionId?: string;
  ts: string;
  /** Redacted one-line situation (what the agent chose or was about to do). */
  context: string;
  /** Redacted features: small scalars (tool, folder pattern, size bucket, ...). */
  features: Record<string, string | number | boolean>;
  options: string[];
  /** What the user chose: absent until known (live calls wait for the user's reaction or a review). */
  choice?: string;
  source: V3Source;
  weight: number;
  agent?: AgentName;
  /** The hook event it was made at (live). */
  event?: string;

  // ─── live calls ───
  /** What the harness did. */
  outcome?: V3Outcome;
  /** P(user wants this checked), after calibration. */
  pCheck?: number;
  /** How sure it was of the side it took, 0.5 to 1. */
  confidence?: number;
  reason?: string;
  /** The call was only recorded: the kind hasn't earned trust, so nothing was sent to the agent. */
  shadow?: boolean;
  /** Uncertain, or the harness steered or stopped: worth the user's eye. */
  worth?: boolean;
  /** The user's verdict on this call (`personify review`). */
  verdict?: "right" | "wrong";
  /** What they would have done instead, in their words (redacted). */
  alt?: string;
}

export const isTrainable = (r: V3Record): boolean => r.choice === OPT_PROCEED || r.choice === OPT_CHECK;

const clean = (s: string, n = 160): string => redactSummary(s, n);

export function fromChoicePoint(p: ChoicePoint, kind: DecisionKind = kindOf(p.kind) ?? "approach"): V3Record | undefined {
  if (p.redirected === undefined) return undefined;
  return {
    id: `h:${p.id}`,
    kind,
    ...(p.repo ? { repo: p.repo } : {}),
    sessionId: p.sessionId,
    ts: p.ts,
    context: clean(p.did),
    features: {},
    options: BINARY,
    choice: p.redirected ? OPT_CHECK : OPT_PROCEED,
    source: "history",
    weight: SOURCE_WEIGHT.history,
  };
}

/** A quiz answer or PR review as a record. "Depends" answers and ones with no known kind are left out. */
export function fromLabel(l: ExtraLabel): V3Record | undefined {
  const kind = kindOf(l.choiceKind ?? l.kind);
  if (!kind) return undefined;
  let choice: string | undefined;
  if (l.source === "quiz" && l.kind === "choice") {
    if (!l.chosen || l.chosen === "depends" || /^depends\b/i.test(l.chosen)) return undefined;
    choice = CAUTIOUS.test(l.chosen) ? OPT_CHECK : OPT_PROCEED;
  } else if (l.source === "quiz" && l.kind === "question" && l.chosen) {
    choice = CAUTIOUS.test(l.chosen) ? OPT_CHECK : OPT_PROCEED;
  } else if (l.yes !== undefined) {
    // work: yes = would send it back; permission and done: yes = they said yes.
    choice = l.kind === "work" ? (l.yes ? OPT_CHECK : OPT_PROCEED) : l.yes ? OPT_PROCEED : OPT_CHECK;
  }
  if (!choice) return undefined;
  return {
    id: `l:${l.id}`,
    kind,
    ...(l.repo ? { repo: l.repo } : {}),
    ts: l.ts,
    context: clean(l.subject),
    features: {},
    options: BINARY,
    choice,
    source: l.source === "pr_review" ? "pr_review" : "quiz",
    weight: SOURCE_WEIGHT[l.source === "pr_review" ? "pr_review" : "quiz"],
  };
}
