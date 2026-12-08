/**
 * One taxonomy for every decision an agent makes while coding. Every older name (DecisionType,
 * choice-point kind, quiz label kind, behaviour category) maps into it; old names stay valid as aliases.
 */
import { RISKY_COMMAND, RISKY_PATH } from "../cli/choices.js";

export const DECISION_KINDS = [
  "ask_or_proceed", // stop to ask, or carry on
  "scope", // how much to change
  "approach", // architecture / pattern
  "risk", // destructive, outward-facing, sensitive
  "dependency", // add or change a library
  "testing", // what to test, whether to run it
  "docs", // write or update documentation
  "error_handling", // how failures are handled
  "naming", // names and renames
  "file_placement", // where new files go
  "git", // commit / amend / branch hygiene
  "check_in", // when to report back
  "done", // when the work counts as finished
] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];

/** Old names → the one taxonomy. */
export const ALIASES: Record<string, DecisionKind> = {
  // DecisionType (shared/schema.ts)
  library_choice: "dependency",
  destructive: "risk",
  done_ness: "done",
  scope: "scope",
  file_placement: "file_placement",
  ask_or_proceed: "ask_or_proceed",
  // choice-point kinds (cli/choices.ts) and quiz kinds
  risk: "risk",
  approach: "approach",
  done: "done",
  // behaviour kinds / other vocabulary
  question: "ask_or_proceed",
  objection: "approach",
  work: "scope",
  permission: "risk",
  choice: "approach",
  dependencies: "dependency",
  tests: "testing",
  test: "testing",
  documentation: "docs",
  errors: "error_handling",
  names: "naming",
  commit: "git",
  report: "check_in",
};

export const isKind = (k: unknown): k is DecisionKind => typeof k === "string" && (DECISION_KINDS as readonly string[]).includes(k);

/** Any known name (new or old) → the kind, or undefined for something unknown. */
export function kindOf(name: string | undefined): DecisionKind | undefined {
  if (!name) return undefined;
  if (isKind(name)) return name;
  return ALIASES[name];
}

export const KIND_LABEL: Record<DecisionKind, string> = {
  ask_or_proceed: "asking or proceeding",
  scope: "scope",
  approach: "approach",
  risk: "risky actions",
  dependency: "dependencies",
  testing: "testing",
  docs: "docs",
  error_handling: "error handling",
  naming: "naming",
  file_placement: "file placement",
  git: "git hygiene",
  check_in: "checking in",
  done: "calling it done",
};

/** What each kind means for the agent, one line (used in the SessionStart instruction and `judge`). */
export const KIND_HELP: Record<DecisionKind, string> = {
  ask_or_proceed: "whether to ask first or go ahead",
  scope: "how much to change",
  approach: "which architecture or pattern to use",
  risk: "a destructive, outward-facing or sensitive action",
  dependency: "adding or changing a library",
  testing: "what to test and whether to run it",
  docs: "whether to write or update docs",
  error_handling: "how failures are handled",
  naming: "names and renames",
  file_placement: "where a new file goes",
  git: "how to commit, amend or branch",
  check_in: "when to report back",
  done: "when the work counts as finished",
};

const TEST_PATH = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[a-z]+$|_test\.(py|go)$|(^|\/)test_[^/]+\.py$/i;
const DOC_PATH = /(^|\/)(docs?|documentation)\/|\.(md|mdx|rst|adoc)$|(^|\/)(readme|changelog|contributing)(\.|$)/i;
const DEP_PATH = /(^|\/)(package\.json|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|requirements[\w.-]*\.txt|pyproject\.toml|poetry\.lock|Pipfile(\.lock)?|go\.mod|go\.sum|Cargo\.(toml|lock)|Gemfile(\.lock)?|composer\.json)$/i;
const TEST_CMD = /\b(npm|pnpm|yarn)\s+(run\s+)?test\b|\b(vitest|jest|pytest|mocha|rspec|phpunit)\b|\bgo\s+test\b|\bcargo\s+test\b|\bunittest\b/i;
const DEP_CMD = /\b(npm|pnpm|yarn|bun)\s+(i|install|add|remove|uninstall)\b|\bpip3?\s+install\b|\bpoetry\s+add\b|\bcargo\s+add\b|\bgo\s+get\b|\bbrew\s+install\b/i;
const GIT_CMD = /\bgit\s+(commit|branch|checkout\s+-b|switch|merge|rebase|stash|tag|cherry-pick|revert)\b/i;
const RENAME_CMD = /\b(git\s+mv|mv)\b/i;

export interface ActionShape {
  tool: string;
  /** Redacted command (Bash) or repo-relative path. */
  command?: string;
  path?: string;
  /** The tool wrote a whole new file. */
  created?: boolean;
}

/** The kind an agent's action is a decision of, from its redacted shape alone. Never reads content. */
export function kindOfAction(a: ActionShape): DecisionKind {
  const cmd = a.command ?? "";
  const p = a.path ?? "";
  if (a.tool === "AskUserQuestion") return "ask_or_proceed";
  if (a.tool === "ExitPlanMode") return "approach";
  if (/^(Bash|Shell)$/.test(a.tool)) {
    if (RISKY_COMMAND.test(cmd)) return "risk";
    if (GIT_CMD.test(cmd)) return "git";
    if (DEP_CMD.test(cmd)) return "dependency";
    if (TEST_CMD.test(cmd)) return "testing";
    if (RENAME_CMD.test(cmd)) return "naming";
    return "approach";
  }
  if (p) {
    if (RISKY_PATH.test(p)) return "risk";
    if (DEP_PATH.test(p)) return "dependency";
    if (TEST_PATH.test(p)) return "testing";
    if (DOC_PATH.test(p)) return "docs";
    if (a.created) return "file_placement";
  }
  return "approach";
}
