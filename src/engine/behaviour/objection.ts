/** Catch work the user would reject before it happens: which actions are scored, and what a block says. */
import type { AgentEvent, DecisionType, Rule } from "../../shared/schema.js";
import { redactSummary } from "../../ingest/decisions.js";
import { relPath } from "../../ingest/episodes.js";
import { isReadOnlyBash } from "../activity.js";
import { selectInjectableRules } from "../doneCheck.js";
import { scopeContext } from "../repoScope.js";
import { rewritesOf } from "../../ingest/rewrites.js";
import type { Store } from "../../daemon/store.js";

const EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Edits, writes and commands that change something. */
export function changesSomething(tool: string, input: Record<string, unknown>): boolean {
  if (EDITS.has(tool)) return true;
  return tool === "Bash" && !isReadOnlyBash(input.command);
}

const MANIFEST = /(^|\/)(package\.json|requirements[\w-]*\.txt|pyproject\.toml|Cargo\.toml|go\.mod|Gemfile|Package\.swift|Podfile)$/;
const INSTALL = /\b(npm|pnpm|yarn|bun)\s+(i|install|add)\b|\bpip3?\s+install\b|\buv\s+(add|pip\s+install)\b|\bpoetry\s+add\b|\bcargo\s+add\b|\bgo\s+get\b|\bgem\s+install\b|\bbrew\s+install\b/;
const PLACES = /(^|[;&|]\s*)(mv|cp|mkdir|touch|ln)\b/;

export function objectionCategory(tool: string, input: Record<string, unknown>): Extract<DecisionType, "scope" | "file_placement" | "library_choice"> {
  const command = str(input.command);
  const path = str(input.file_path) || str(input.path) || str(input.notebook_path);
  if (INSTALL.test(command) || MANIFEST.test(path)) return "library_choice";
  if (tool === "Write" || PLACES.test(command)) return "file_placement";
  return "scope";
}

/** How often the user has rewritten the agent's edits to this file: from history, plus live turns since. */
export function userRewrites(store: Store, repo: string | undefined, path: string): number {
  const past = rewritesOf(store.listDecisions(repo ? { repo } : {}), repo, path);
  const since = past.reduce((m, d) => (d.timestamp > m ? d.timestamp : m), "");
  return past.length + store.listTurnFeedback().filter((f) => f.repo === repo && f.timestamp > since && f.userChanged.includes(path)).length;
}

export const changedPath = (event: AgentEvent): string | undefined => {
  const t = event.tool!;
  const path = str(t.input.file_path) || str(t.input.path) || str(t.input.notebook_path);
  return path ? relPath(path, event.cwd) : undefined;
};

/** "Write: src/generated/types.ts" or the redacted command. Location matters to rules, content never appears. */
export function describeChange(event: AgentEvent): string {
  const t = event.tool!;
  const path = str(t.input.file_path) || str(t.input.path) || str(t.input.notebook_path);
  const what = path ? relPath(path, event.cwd) : str(t.input.command);
  return redactSummary(`${t.name}: ${what}`, 160);
}

/** Rules that may be quoted at the agent: ones the model pointed to, in the category being judged. */
export function objectionRules(store: Store, category: DecisionType, repo: string | undefined, root: string | undefined, ruleIds: string[]): Rule[] {
  const all = store.listRules({ activeOnly: true });
  const scope = scopeContext(store, all, { ...(repo ? { repo } : {}), ...(root ? { root } : {}) });
  const usable = selectInjectableRules(all, repo, Number.MAX_SAFE_INTEGER, scope);
  return usable.filter((r) => ruleIds.includes(r.id) && r.decisionType === category).slice(0, 2);
}

export function objectionReason(name: string, rules: Rule[], note?: string): string {
  const quoted = rules.map((r) => `"${redactSummary(r.text, 140)}"`).join(" and ");
  return `Personify: ${name}'s rule ${quoted} applies to this.${note ? ` ${name} ${note}.` : ""} Change course so it holds, then carry on.`;
}
