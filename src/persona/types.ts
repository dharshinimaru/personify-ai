/**
 * What a decision record holds beyond a situation, a guess and an outcome: the options there were, why
 * the person chose, when their rule flips, how firmly they chose, and whether the choice held up.
 *
 * Everything here stays on this machine, except what src/share picks out field by field. The closed
 * lists below are also what sharing may send, so a value added here must be added to share/schema.ts.
 */

export const TASK_TYPES = ["fix", "feature", "refactor", "test", "docs", "research", "other"] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export const LANGUAGES = ["typescript", "javascript", "python", "go", "rust", "ruby", "php", "java", "swift", "other", "unknown"] as const;
export type Language = (typeof LANGUAGES)[number];

export const FRAMEWORKS = ["next", "react", "vue", "svelte", "angular", "nestjs", "express", "fastify", "django", "flask", "fastapi", "rails", "laravel", "spring", "none"] as const;
export type Framework = (typeof FRAMEWORKS)[number];

export const STAGES = ["prototype", "production", "unknown"] as const;
export type Stage = (typeof STAGES)[number];

export interface Situation {
  taskType: TaskType;
  language: Language;
  framework: Framework;
  /** Tool calls so far in the session. */
  step: number;
  /** Minutes since the prompt being worked on. */
  minutes: number;
  /** Files changed so far in the session. */
  filesChanged: number;
  testsRun: boolean;
  /** The change not yet handed back: files and (roughly) lines written in this turn. */
  pendingFiles: number;
  pendingLines: number;
  away: boolean;
  testsExist?: boolean;
  stage: Stage;
  /** The prompt used deadline words. */
  deadline: boolean;
}

export const FAMILIES = ["permission", "scope", "done", "approach"] as const;
export type Family = (typeof FAMILIES)[number];

export const FAMILY_OPTIONS = {
  permission: ["proceed", "ask", "deny"],
  scope: ["as_asked", "smaller", "bigger"],
  done: ["hand_off", "verify_first", "keep_going"],
  approach: ["extend", "new", "refactor_first"],
} as const satisfies Record<Family, readonly string[]>;

export interface Choices {
  family: Family;
  /** The typed alternatives, or the approaches the agent named (its words, redacted; never shared). */
  offered: string[];
  /** The one the agent was about to take. */
  agent: string;
  /** The one the person ended up with; absent until known, or when their reaction doesn't say which. */
  person?: string;
}

export const PACES = ["immediate", "hesitated"] as const;
export const FIRM_WORDS = ["never", "always", "for_now"] as const;
export type FirmWord = (typeof FIRM_WORDS)[number];

export interface Strength {
  /** Seconds between being able to answer and answering. */
  answerSeconds?: number;
  pace?: (typeof PACES)[number];
  words?: FirmWord;
  /** Times the same correction was made before. */
  repeats?: number;
}

/** The features of a situation a condition ("it depends on…") can name. */
export const COND_FEATURES = ["tests", "stage", "size", "deadline", "away"] as const;
export type CondFeature = (typeof COND_FEATURES)[number];

export interface Condition {
  features: CondFeature[];
  /** Their words, redacted. Shared only when no feature matched, and only with the text consent. */
  text?: string;
  at: string;
  /** Said as an answer, or found inside a reason. */
  from: "answer" | "reason";
}

export const LATER = ["kept", "edited", "reverted", "deleted"] as const;
export type LaterStatus = (typeof LATER)[number];
export const LATER_BY = ["user", "agent", "both"] as const;

/** Whether the change held up a day later. Counts only. */
export interface After {
  status: LaterStatus;
  /** Who changed it, when it was edited or reverted. */
  by?: (typeof LATER_BY)[number];
  /** Of the lines the agent wrote: how many, and how many are still there. */
  lines: number;
  kept: number;
  userCommits: number;
  agentCommits: number;
  at: string;
}

export interface TouchedFile {
  /** Repo-relative. */
  path: string;
  /** git blob of the file as the agent left it, and as it was before the turn. */
  after: string;
  base?: string;
  /** Short hashes of the lines the agent added. Never the lines. */
  added: string[];
}

export interface Touched {
  root: string;
  /** The commit checked out before the turn. */
  head?: string;
  at: string;
  files: TouchedFile[];
}
