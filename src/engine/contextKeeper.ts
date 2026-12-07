/**
 * [7] Context keeper: renders the text injected on session_start (startup/resume/clear/compact).
 * At most MAX_LINES lines: task goal (+ redirections), top active non-done_ness rules, when to call `judge`, red lines.
 *
 * The task is persisted by captureGoal on prompt_submit, so there is nothing to snapshot on
 * pre_compact; `snapshot` is a deliberate no-op. Output is built only from stored Task goals
 * (already redacted), Rule text and red-line labels; it never contains prompt text or code.
 */
import type { ContextKeeper } from "../shared/contracts.js";
import type { RedLine, Rule } from "../shared/schema.js";
import type { Store } from "../daemon/store.js";
import { redactSummary } from "../ingest/decisions.js";
import { selectInjectableRules } from "./doneCheck.js";
import { scopeContext } from "./repoScope.js";
import { splitGoal, taskIdFor } from "./taskGoal.js";

export const MAX_LINES = 20;
const MAX_RULES = 5;
const LINE = 160;

/** Two lines: when to call `judge`. Only said if the tool exists, so it costs nothing where it doesn't. */
const JUDGE_LINES = [
  "Before you choose an approach, widen scope, take a risky action, or decide whether to ask, call the personify `judge` tool if you have it",
  "(risk, approach, diff_summary or question). act = go ahead, ask = ask them, hold = not without them.",
];

const BUILTIN_RED_LINE = "Never read or touch credentials (.env, keys, ssh, keychain); ask the user instead.";

const ACTION_TEXT: Record<Extract<RedLine, { kind: "action" }>["action"], string> = {
  delete_files: "Never delete files without asking.",
  force_push: "Never force push.",
  rewrite_history: "Never rewrite git history.",
  db_migration: "Never run database migrations without asking.",
  add_dependency: "Never add dependencies without asking.",
  credential_access: "Never access credentials, keychain, or secret files without asking.",
};

const describeRedLine = (r: RedLine): string =>
  r.kind === "action" ? (ACTION_TEXT[r.action] ?? "") : `Never touch paths matching ${redactSummary(r.glob, 60)}.`;

export function renderContext(store: Store, sessionId: string, repo?: string, root?: string): string {
  const task = store.getTask(taskIdFor(sessionId));
  const all = store.listRules({ activeOnly: true });
  const scope = scopeContext(store, all, { ...(repo ? { repo } : {}), ...(root ? { root } : {}) });
  // done_ness verification rules belong to the done-check only; never inject them up front.
  const rules: Rule[] = selectInjectableRules(all, repo, Number.MAX_SAFE_INTEGER, scope)
    .filter((r) => r.decisionType !== "done_ness")
    .slice(0, MAX_RULES);
  if (!task && rules.length === 0) return ""; // nothing learned yet: inject nothing

  const lines: string[] = ["personify — your intent for this work:"];
  if (task) {
    const { goal, redirections } = splitGoal(task.goal);
    lines.push(`Task goal: ${redactSummary(goal, LINE)}`);
    for (const r of redirections) lines.push(`Redirected: ${redactSummary(r, LINE)}`);
  }
  if (rules.length) {
    lines.push("Active rules:");
    for (const r of rules) lines.push(`- ${redactSummary(r.text, LINE)}`);
  }
  const redLines = [BUILTIN_RED_LINE];
  try {
    for (const r of store.getSettings()?.redLines ?? []) {
      const t = describeRedLine(r);
      if (t) redLines.push(t);
    }
  } catch {
    /* settings are optional */
  }
  const tail = [...JUDGE_LINES, "Red lines:", ...redLines.map((t) => `- ${t}`)];
  // Over budget: the task and rules give way, never the red lines or the judge instruction.
  return [...lines.slice(0, Math.max(1, MAX_LINES - tail.length)), ...tail].slice(0, MAX_LINES).join("\n");
}

export class EngineContextKeeper implements ContextKeeper {
  constructor(private readonly store: Store) {}
  async snapshot(_sessionId: string): Promise<void> {}
  async render(sessionId: string, repo?: string): Promise<string> {
    return renderContext(this.store, sessionId, repo);
  }
}
