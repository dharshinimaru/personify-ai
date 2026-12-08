/**
 * Types for judging the agent's work (diffs) and for labels from outside live use.
 * Paths, sizes and short redacted summaries only: no file content ever lands in these records.
 */

export type WorkLabel = "accept" | "edit" | "reject";

export interface WorkChange {
  /** Repo-relative paths the turn changed. */
  files: string[];
  /** Characters written and replaced. A size measure, not content. */
  added: number;
  removed: number;
  /** Files written whole (new or overwritten). */
  created: number;
}

export interface WorkRecord extends WorkChange {
  id: string;
  sessionId: string;
  repo?: string;
  ts: string;
  summary: string;
  /** What the user did next; absent until known. */
  label?: WorkLabel;
  /** P(edit or reject): before and after calibration. Absent on turns never scored. */
  raw?: number;
  p?: number;
  threshold?: number;
  /** No basis of the user's own to act on, whatever `p` says. */
  held?: boolean;
  /** The check was on when this was scored. */
  live: boolean;
  /** Personify sent the agent back. */
  auto?: boolean;
  /** The user reversed that send-back. */
  reversed?: boolean;
  /** "history" = read from past transcripts; absent = a live turn. */
  source?: "history";
  /** Claude Code's permission_mode. */
  mode?: string;
  reason?: string;
}

export type LabelSource = "quiz" | "pr_review";

export interface ExtraLabel {
  id: string;
  source: LabelSource;
  ts: string;
  repo?: string;
  kind: "permission" | "work" | "done" | "question" | "choice";
  /** permission: "Bash: git push"; work/done: a redacted summary; question: the question. */
  subject: string;
  /** Repo-relative paths (work). */
  files?: string[];
  options?: string[];
  proposed?: string;
  /** permission/done: the user said yes. work: the user would send it back (changes requested). */
  yes?: boolean;
  /** question and choice: the option they picked ("depends" when they gave only a condition). */
  chosen?: string;
  /** choice (deep quiz): which kind of agent choice the question was about. */
  choiceKind?: "ask_or_proceed" | "risk" | "approach" | "scope" | "done";
  /** choice: what it depends on, in their words (redacted). */
  depends?: string;
  /** choice: answered with "last time you picked…" on screen (review mode), so it isn't an independent pick. */
  anchored?: boolean;
}

/** A quiz or review label counts this much against one live answer. */
export const EXTRA_WEIGHT = 0.5;
