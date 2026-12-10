/**
 * The words every default screen uses. One list of kinds of decision, one state each, plain actions.
 * Internal names (permission types, behaviour keys, decision kinds) never reach the screen from here.
 */
import type { DecisionType } from "../shared/schema.js";
import type { DecisionKind } from "../v3/taxonomy.js";

export type UiKind =
  | "prompts"
  | "done"
  | "scope"
  | "approach"
  | "risk"
  | "dependencies"
  | "tests"
  | "docs"
  | "errors"
  | "naming"
  | "files"
  | "git"
  | "checkins";

interface Words {
  /** What screens call it. */
  label: string;
  /** What `personify on <name>` takes; the first is the one screens print. */
  names: string[];
  kind: DecisionKind;
}

export const UI: Record<UiKind, Words> = {
  prompts: { label: "Permission prompts", names: ["prompts", "permission prompts", "permissions"], kind: "ask_or_proceed" },
  done: { label: "Done check", names: ["done", "done check"], kind: "done" },
  scope: { label: "Scope", names: ["scope"], kind: "scope" },
  approach: { label: "Approach", names: ["approach"], kind: "approach" },
  risk: { label: "Risk", names: ["risk"], kind: "risk" },
  dependencies: { label: "Dependencies", names: ["dependencies", "deps"], kind: "dependency" },
  tests: { label: "Tests", names: ["tests", "testing"], kind: "testing" },
  docs: { label: "Docs", names: ["docs"], kind: "docs" },
  errors: { label: "Error handling", names: ["errors", "error handling"], kind: "error_handling" },
  naming: { label: "Naming", names: ["naming"], kind: "naming" },
  files: { label: "File placement", names: ["files", "file placement"], kind: "file_placement" },
  git: { label: "Git", names: ["git"], kind: "git" },
  checkins: { label: "Check-ins", names: ["check-ins", "checkins", "check ins"], kind: "check_in" },
};

export const UI_KINDS = Object.keys(UI) as UiKind[];

const squash = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, " ");

/** A plain kind name, in any case. */
export function parseUiKind(s: string): UiKind | undefined {
  const want = squash(s);
  return UI_KINDS.find((k) => UI[k].label.toLowerCase() === want || UI[k].names.includes(want));
}

export const uiOfKind = (kind: DecisionKind): UiKind => UI_KINDS.find((k) => UI[k].kind === kind)!;
export const labelOfKind = (kind: DecisionKind): string => UI[uiOfKind(kind)].label;

/** Where a question or a stopped change belongs. */
export function uiOfCategory(category: DecisionType): UiKind {
  if (category === "scope") return "scope";
  if (category === "file_placement") return "files";
  if (category === "library_choice") return "dependencies";
  if (category === "done_ness") return "done";
  if (category === "destructive") return "risk";
  return "checkins";
}

/** What the user usually wants for a kind, to finish "the user usually ...". */
export const HABIT: Record<DecisionKind, string> = {
  ask_or_proceed: "wants to be asked before going ahead",
  scope: "keeps changes small and to the task",
  approach: "wants a say before a different approach",
  risk: "wants to be asked before a risky step",
  dependency: "avoids adding or changing dependencies",
  testing: "wants a say in what gets tested or run",
  docs: "wants a say before docs change",
  error_handling: "wants a say in how failures are handled",
  naming: "keeps the existing names",
  file_placement: "wants a say in where new files go",
  git: "wants to be asked before git changes like this",
  check_in: "wants a check-in before this goes further",
  done: "does not call this finished yet",
};

/** The same, said to the user: "you usually ...". */
export const HABIT_YOU: Record<DecisionKind, string> = {
  ask_or_proceed: "want to be asked before going ahead",
  scope: "keep changes small and to the task",
  approach: "want a say before a different approach",
  risk: "want to be asked before a risky step",
  dependency: "avoid adding or changing dependencies",
  testing: "want a say in what gets tested or run",
  docs: "want a say before docs change",
  error_handling: "want a say in how failures are handled",
  naming: "keep the existing names",
  file_placement: "want a say in where new files go",
  git: "want to be asked before git changes like this",
  check_in: "want a check-in before this goes further",
  done: "don't call work like this finished",
};

/** The one sentence shown wherever something is still Learning. */
export const LEARNING_LINE = "It guesses silently and checks itself against what you do. Nothing changes for your agent.";

export const pct = (x: number): number => Math.round(x * 100);
export const plural = (n: number, word: string, many = `${word}s`): string => `${n} ${n === 1 ? word : many}`;
