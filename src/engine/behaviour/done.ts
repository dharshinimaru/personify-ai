/** "You'd say it isn't done": what a block on a done claim says, built only from the user's own rules. */
import type { Rule } from "../../shared/schema.js";
import type { Store } from "../../daemon/store.js";
import { redactSummary } from "../../ingest/decisions.js";
import { selectInjectableRules } from "../doneCheck.js";
import { doneNessRules, relevantRules } from "../stopCheck.js";
import { scopeContext } from "../repoScope.js";

export function doneReasonRules(store: Store, repo: string | undefined, root: string | undefined, goal: string, editedPaths: string[], ruleIds: string[]): Rule[] {
  const all = store.listRules({ activeOnly: true });
  const scope = scopeContext(store, all, { ...(repo ? { repo } : {}), ...(root ? { root } : {}) });
  const usable = selectInjectableRules(all, repo, Number.MAX_SAFE_INTEGER, scope);
  const picked = usable.filter((r) => ruleIds.includes(r.id));
  const rules = [...picked, ...relevantRules(doneNessRules(store, repo, root), goal, editedPaths)];
  return [...new Map(rules.map((r) => [r.id, r])).values()].slice(0, 3);
}

export function doneReason(name: string, rules: Rule[]): string {
  return `Personify: before finishing, ${name} would likely say this isn't done. Their rules: ${rules.map((r) => `"${redactSummary(r.text, 140)}"`).join("; ")}. Check each one now (run the tests if a rule needs it), fix what fails, then finish.`;
}
