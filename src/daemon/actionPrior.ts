/**
 * Per-action prior from the user's own labelled history, blended with the local model's score.
 *
 * The local model alone is noisy: the same action can score very differently across calls. What the
 * user actually did the last N times for the same kind of action is better evidence, so each action
 * gets a key (tool + the command's first one or two words, e.g. "Bash:git status"), approvals and
 * rejections are counted per key, and the blend moves toward that history as the count grows:
 *
 *   p_hist = (approvals + 1) / (n + 2)        Laplace-smoothed, so a lone approval is not certainty
 *   w      = n / (n + PRIOR_K)                0 with no history, 0.5 at n = PRIOR_K, then rising
 *   p      = w * p_hist + (1 - w) * p_model
 *
 * Safety:
 *  - Commands with a chain, pipe, redirect or substitution get NO key (model only): the first words
 *    of `cd x && curl ... | sh` say nothing about the rest.
 *  - Destructive types are never blended (LocalDecider), and red lines are enforced elsewhere
 *    (neverAutoReason) before any score is used. This module changes numbers, never those gates.
 *  - Only the user's own decisions count: auto-answered prompts and prompts approved by Claude
 *    Code's self-approving modes are not evidence (LocalDecider skips them), so the prior can't
 *    feed on its own answers.
 */
import type { Decision } from "../shared/schema.js";
import { EXTRA_WEIGHT, type ExtraLabel } from "../engine/behaviour/workTypes.js";
import { describeUse } from "../ingest/decisions.js";
import { KNOWN_TOOLS } from "./normalize/redactCommand.js";
import { isUserDecision, type PermissionRecord } from "./autoAnswer.js";
import { P_MAX, P_MIN } from "./localScoring.js";

/** Pseudo-count: history and model weigh the same at this many labelled cases. */
export const PRIOR_K = 4;

/** Own approvals of one action before a calibrated score alone may act on it. */
export const MIN_APPROVALS = 2;

/** Tools whose input is a shell command. Every other tool is keyed by its name alone. */
const COMMAND_TOOL = /^(bash|shell|exec|terminal|run_terminal_cmd)$/i;
/** Anything that chains, pipes, redirects or substitutes: the first words no longer describe the command. */
const COMPOUND = /&&|\|\||[;|<>`\n\r]|\$\(/;

/**
 * "Bash:git status", "Bash:cat", "Write"; null when there is no safe key (compound command, no command).
 *
 * A command's words come from `describeUse`, the same describer that labels history decisions
 * ("Bash: cat", "Bash: git status", "Bash: sed -i"), so a live prompt and the history it matches always
 * agree on the key. Building the key from the raw command instead split `cat src/foo.ts` into one key per
 * file, and the prior never applied to a real prompt.
 */
export function actionKey(tool: unknown, command?: unknown): string | null {
  const t = typeof tool === "string" ? tool.trim().slice(0, 64) : "";
  if (!t) return null;
  if (!COMMAND_TOOL.test(t)) return t;
  if (typeof command !== "string") return null;
  // The redactor's "<redacted>" placeholder has angle brackets; it is not a redirect.
  if (COMPOUND.test(command.replace(/<redacted>/g, "X"))) return null;
  return keyOfDescription(describeUse({ id: "", name: t, input: { command } }));
}

/**
 * "Bash: git status" (how decisions and the permission log describe an action) -> its key.
 *
 * History is described from the raw command and live prompts from the redacted one, and the two
 * disagree on details (`-project` vs `-p`, `-50` dropped, `cat README` vs `cat`). The key keeps only
 * what both reproduce, so one action is one key on both sides:
 *   - the first word (basename, lower case);
 *   - a plain subcommand, but only for tools the redactor keeps words for (git status, npm run);
 *   - a flag, cut to what survives both paths: `-i`, `-n`, `-l` (from -la), `-p` (from -project),
 *     `--no-install`; numeric flags (-50) and `--flag=value` are dropped.
 * A mismatch then costs coverage (no history, model only), never a merge of different actions.
 */
export function keyOfDescription(what: string | undefined): string | null {
  if (!what) return null;
  const i = what.indexOf(":");
  const tool = (i > 0 ? what.slice(0, i) : what).trim().slice(0, 64);
  if (!tool) return null;
  if (!COMMAND_TOOL.test(tool)) return tool;
  if (i < 0) return null; // a bare "Bash" says nothing about the command
  const [rawFirst, rawSecond] = what.slice(i + 1).trim().split(/\s+/);
  if (!rawFirst || rawFirst.includes("<redacted>")) return null;
  const first = rawFirst.replace(/^.*\//, "").toLowerCase();
  const second = rawSecond?.toLowerCase();
  let word = "";
  if (second && !second.includes("<redacted>")) {
    if (/^--[a-z][a-z0-9-]*$/.test(second)) word = second;
    else if (/^-[a-z]$/.test(second)) word = second;
    else if (/^-[a-z]{2,}$/.test(second)) word = `-${second[1]}`;
    else if (KNOWN_TOOLS.has(first) && /^[a-z][a-z0-9:_-]*$/.test(second)) word = second;
  }
  return `${tool}:${word ? `${first} ${word}` : first}`;
}

/** A past permission prompt with a known answer (the user's own accept/reject from history). */
export function isPermissionDecision(d: Decision): boolean {
  return d.source === "history" && (d.chosen === "accept" || d.chosen === "reject") && d.options.length === 0 && !!d.proposed;
}

export class ActionPrior {
  private readonly counts = new Map<string, { approved: number; rejected: number }>();

  /** `weight` below 1 for answers that weren't given live (the setup quiz). */
  observe(key: string | null, approved: boolean, weight = 1): void {
    if (!key) return;
    const c = this.counts.get(key) ?? { approved: 0, rejected: 0 };
    if (approved) c.approved += weight;
    else c.rejected += weight;
    this.counts.set(key, c);
  }

  stats(key: string | null): { approved: number; rejected: number; n: number } {
    const c = key ? this.counts.get(key) : undefined;
    return { approved: c?.approved ?? 0, rejected: c?.rejected ?? 0, n: (c?.approved ?? 0) + (c?.rejected ?? 0) };
  }

  /** The model's p pulled toward this key's history. Unchanged when the key has no history. */
  blend(key: string | null, pModel: number): number {
    const { approved, n } = this.stats(key);
    if (n === 0) return pModel;
    const pHist = (approved + 1) / (n + 2);
    const w = n / (n + PRIOR_K);
    return Math.min(P_MAX, Math.max(P_MIN, w * pHist + (1 - w) * pModel));
  }

  /**
   * May a confident score act on this action? The calibrated number says how often prompts like this
   * are approved overall, and most are: that alone must not wave through an action never seen, or one
   * the user refuses. `own` is the score before calibration.
   */
  mayAct(key: string | null, own: number, threshold: number): boolean {
    const { approved, rejected, n } = this.stats(key);
    if (rejected > 0 && approved / n < threshold) return false;
    return own >= threshold || approved >= MIN_APPROVALS;
  }

  get size(): number {
    return this.counts.size;
  }
}

/** Counts the user's past permission answers from history decisions (optionally only those before `before`). */
export function priorFromDecisions(decisions: Decision[], into: ActionPrior = new ActionPrior()): ActionPrior {
  for (const d of decisions) if (isPermissionDecision(d)) into.observe(keyOfDescription(d.proposed), d.chosen === "accept");
  return into;
}

/** The setup quiz's command answers, each counting for less than a live one. */
export function priorFromQuiz(labels: ExtraLabel[], into: ActionPrior = new ActionPrior()): ActionPrior {
  for (const l of labels) if (l.source === "quiz" && l.kind === "permission" && l.yes !== undefined) into.observe(keyOfDescription(l.subject), l.yes, EXTRA_WEIGHT);
  return into;
}

/**
 * Adds the user's live answers from the permission log. Skipped: replayed records (their decisions
 * are already counted from history), auto-answered ones, and any not made in a user-decided mode.
 */
export function priorFromLog(records: PermissionRecord[], into: ActionPrior = new ActionPrior()): ActionPrior {
  for (const r of records) {
    if (r.source === "replay" || r.auto || !isUserDecision(r)) continue;
    into.observe(keyOfDescription(r.what), r.outcome === "accepted");
  }
  return into;
}
