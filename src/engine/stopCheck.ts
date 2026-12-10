/**
 * Done-check on stop: if the session's task has active done_ness rules, block the stop once with
 * a short verification checklist built from the goal + those rules. Respects stop_hook_active, so
 * the follow-up stop is never blocked again.
 *
 * Returns a `deny` HookAction (a block with a reason). NOTE for Track B: formatClaudeCode's Stop
 * case currently only turns `answer` into {"decision":"block"}; it must also map `deny`.
 */
import type { AgentEvent, HookAction, Rule } from "../shared/schema.js";
import type { Store } from "../daemon/store.js";
import { redactSummary } from "../ingest/decisions.js";
import { selectInjectableRules } from "./doneCheck.js";
import { sessionActivity } from "./activity.js";
import { scopeContext, type RepoInfo } from "./repoScope.js";
import { latestGoal, splitGoal, taskIdFor } from "./taskGoal.js";

const MAX_CHECKS = 4;
const MAX_REASON = 700;

export function doneNessRules(store: Store, repo?: string, root?: string): Rule[] {
  const all = store.listRules({ activeOnly: true });
  const scope = scopeContext(store, all, { ...(repo ? { repo } : {}), ...(root ? { root } : {}) });
  return selectInjectableRules(all, repo, Number.MAX_SAFE_INTEGER, scope).filter((r) => r.decisionType === "done_ness");
}

/** Rules about sims, screens, reloads or visual references only make sense for app/UI work. */
const UI_RULE = /\b(sim|sims|simulator|ui|ux|screen|screens|onboarding|reload|reference|figma|frontend|layout|visual|app)\b/i;
const UI_GOAL = /\b(ui|ux|app|apps|screen|screens|view|views|page|pages|onboarding|sim|simulator|layout|design|button|animation|style|styles|css|swiftui|ios|frontend|figma|tab|modal|navigation|world)\b/i;
const UI_PATH =
  /\.(tsx|jsx|vue|svelte|css|scss|html|storyboard|xib|xcassets)$|\.xcodeproj\/|\.xcassets\/|\/(assets|views?|components?|screens?|ui|pages?)\/|(?:View|Screen|Scene|Cell|Controller)\.swift$|\/(?:Views?|Screens?|UI)\/[^/]*\.swift$/i;

export function involvesUi(goal: string, editedPaths: string[]): boolean {
  return UI_GOAL.test(goal) || editedPaths.some((p) => UI_PATH.test(p));
}

/**
 * General verification rules always apply; UI/sim rules only when the ORIGINAL goal summary or the
 * edited files are UI work. Redirections are deliberately ignored (they quote and argue about rules).
 */
export function relevantRules(rules: Rule[], goal: string, editedPaths: string[]): Rule[] {
  const ui = involvesUi(goal, editedPaths);
  return rules.filter((r) => ui || !UI_RULE.test(r.text)).slice(0, MAX_CHECKS);
}

export function buildChecklist(goal: string, rules: Rule[]): string {
  const g = redactSummary(latestGoal(goal), 160);
  const items = rules.map((r, i) => `${i + 1}. ${redactSummary(r.text, 140)}`);
  const text = [
    "Personify: before you stop, verify against the task goal and confirm each item (this check runs once):",
    `Goal: ${g}`,
    ...items,
    "If anything is unverified, do it now. Then state what you verified and finish.",
  ].join("\n");
  return text.length > MAX_REASON ? text.slice(0, MAX_REASON - 1).trimEnd() + "…" : text;
}

export function doneCheck(store: Store, event: AgentEvent, stopHookActive: boolean, info: RepoInfo = {}): HookAction {
  if (stopHookActive) return { action: "allow" };
  const task = store.getTask(taskIdFor(event.sessionId));
  if (!task) return { action: "allow" };
  // No code changes this turn (Q&A, read-only work, or only non-edit commands like a service restart):
  // nothing was built, so there is nothing to verify.
  const act = sessionActivity(store, event.sessionId);
  if (!act.edited) return { action: "allow" };
  const rules = relevantRules(doneNessRules(store, info.repo ?? event.repo, info.root), splitGoal(task.goal).goal, act.editedPaths);
  if (rules.length === 0) return { action: "allow" };
  return { action: "deny", reason: buildChecklist(task.goal, rules) };
}
