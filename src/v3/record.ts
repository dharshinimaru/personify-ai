/**
 * One record per decision, whatever its source. Free text is a redacted one-liner; never code or prompts.
 *
 * The model's target is binary and the same for every kind: given what the agent chose (or is about to),
 * does the user let it stand ("proceed") or want it checked, changed or asked about first ("check")?
 * Multi-option picks (the quiz) keep their options and pick, and are mapped onto the binary target for
 * the consult model.
 */
import type { AgentName, Decision } from "../shared/schema.js";
import type { ExtraLabel, WorkRecord } from "../engine/behaviour/workTypes.js";
import type { Store } from "../daemon/store.js";
import type { ChoicePoint } from "../cli/choices.js";
import { CAUTIOUS } from "../cli/quizPredict.js";
import { redactSummary } from "../ingest/decisions.js";
import type { After, Choices, Condition, Situation, Strength, Touched } from "../persona/types.js";
import { parseCondition } from "../persona/conditions.js";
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
  /** Below the kind's confidence threshold when it was made: it would rather have asked. */
  unsure?: boolean;
  /** Uncertain, or the harness steered or stopped: worth the user's eye. */
  worth?: boolean;
  /** How long the consult took, and which path scored it. */
  ms?: number;
  path?: "fast" | "model" | "none";
  /** The experiment arm the session was in. */
  arm?: "on" | "off";
  /** The user's verdict on this call (`personify review`). */
  verdict?: "right" | "wrong";
  /** When you answered a review card about it. */
  reviewedAt?: string;
  /** What they would have done instead, in their words (redacted). */
  alt?: string;

  // ─── the person's judgment (src/persona) ───
  situation?: Situation;
  choices?: Choices;
  /** Why they chose it, in their words (redacted). Not `reason`, which is Personify's own. */
  why?: string;
  whyAt?: string;
  /** When their rule flips. */
  condition?: Condition;
  strength?: Strength;
  /** Repo-relative files this call changed or was about to. */
  files?: string[];
  /** How the agent left them, for the 24-hour check. */
  touched?: Touched;
  /** Whether it held up a day later: a label of its own, apart from `choice`. */
  after?: After;
  /** The person said to do it anyway: what Personify stopped went through. */
  overridden?: boolean;
  /** The short number `log`, `why` and `review` show; given the first time it is listed. */
  n?: number;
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
  const parsed = l.depends ? parseCondition(l.depends, l.ts) : undefined;
  const condition = parsed?.features.length ? parsed : undefined;
  // "It depends" with no pick: nothing to train on, but the model learns what that kind turns on.
  if (l.chosen === "depends" || /^depends\b/i.test(l.chosen ?? "")) {
    return condition ? { id: `l:${l.id}`, kind, ...(l.repo ? { repo: l.repo } : {}), ts: l.ts, context: clean(l.subject), features: {}, options: BINARY, source: "quiz", weight: SOURCE_WEIGHT.quiz, condition } : undefined;
  }
  if (l.source === "quiz" && l.kind === "choice") {
    if (!l.chosen) return undefined;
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
    ...(condition ? { condition } : {}),
  };
}

/** A labelled decision (permission prompt, done claim, ...): accepted → proceed; rejected, interrupted or corrected → check. Unlabelled and noise rows are left out. */
export function fromDecision(d: Decision): V3Record | undefined {
  if (d.chosenBy === "model_shadow") return undefined;
  const kind = kindOf(d.type);
  if (!kind) return undefined;
  let choice: string | undefined;
  if (d.chosen === "accept") choice = OPT_PROCEED;
  else if (d.chosen === "reject" || d.chosen === "interrupted" || d.signal === "correction" || d.signal === "revert") choice = OPT_CHECK;
  if (!choice) return undefined;
  const source: V3Source = d.source === "live" ? "live" : d.source === "history" ? "history" : "quiz";
  const tool = d.options.find((o) => o.startsWith("tool="));
  return {
    id: `d:${d.id}`,
    kind,
    ...(d.context.repo ? { repo: d.context.repo } : {}),
    ts: d.timestamp,
    context: clean(d.proposed ?? tool ?? d.type),
    features: tool ? { tool: tool.slice(5) } : {},
    options: BINARY,
    choice,
    source,
    weight: SOURCE_WEIGHT[source],
  };
}

/** A turn that changed files and what the user did next: accepted → proceed; edited or rejected → check. */
export function fromWork(w: WorkRecord): V3Record | undefined {
  if (!w.label) return undefined;
  const wide = w.files.length >= 4 || w.created >= 2;
  const source: V3Source = w.source === "history" ? "history" : "live";
  return {
    id: `w:${w.id}`,
    kind: wide ? "scope" : "approach",
    ...(w.repo ? { repo: w.repo } : {}),
    sessionId: w.sessionId,
    ts: w.ts,
    context: clean(w.summary),
    features: { files: w.files.length, created: w.created },
    options: BINARY,
    choice: w.label === "accept" ? OPT_PROCEED : OPT_CHECK,
    source,
    weight: SOURCE_WEIGHT[source],
  };
}

/** Everything the model may learn from, deduplicated: the v3 table plus labelled decisions, work turns, quiz and PR-review labels. */
export function loadRecords(store: Pick<Store, "listV3" | "listDecisions" | "listWork" | "listLabels">): V3Record[] {
  const out = new Map<string, V3Record>();
  const add = (r: V3Record | undefined): void => void (r && !out.has(r.id) && out.set(r.id, r));
  const own = store.listV3();
  for (const r of own) add(r);
  for (const d of store.listDecisions()) add(fromDecision(d));
  // Past turns are already in the v3 table once seeded (v3/seed.ts): don't count them twice.
  const seeded = own.some((r) => r.source === "history");
  for (const w of store.listWork()) if (!(seeded && w.source === "history")) add(fromWork(w));
  for (const l of store.listLabels()) add(fromLabel(l));
  return [...out.values()].sort((a, b) => a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id));
}
