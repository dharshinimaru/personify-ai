/**
 * Permission rules the user wrote in their agents' own settings. An action an "ask" or "deny" rule
 * names is never answered for them, in any repo the rule covers. Matching errs toward asking.
 */
import type { Store } from "./store.js";

export interface AgentRule {
  /** Claude Code's tool name ("Bash", "Edit", "WebFetch", ...). */
  tool: string;
  /** What is in the parentheses; absent = every use of the tool. */
  spec?: string;
  /** Repo name for a project rule; absent = every repo. */
  repo?: string;
}

const KEY = "agent_never";
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** "Bash(npm run test:*)" -> {tool: "Bash", spec: "npm run test:*"}. Null if it isn't a rule. */
export function parseAgentRule(text: unknown, repo?: string): AgentRule | null {
  if (typeof text !== "string") return null;
  const m = /^\s*([A-Za-z_][\w.-]*)\s*(?:\((.*)\))?\s*$/s.exec(text);
  if (!m) return null;
  const tool = m[1] === "Shell" ? "Bash" : m[1]!;
  const spec = m[2]?.trim();
  return { tool, ...(spec && spec !== "*" ? { spec: spec.slice(0, 200) } : {}), ...(repo ? { repo } : {}) };
}

const escape = (s: string): string => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
const wildcard = (s: string): RegExp => new RegExp(`^${escape(s).replace(/\*+/g, ".*")}$`, "s");

function matchesCommand(spec: string, command: string): boolean {
  // Any part of a compound command counts.
  const parts = [command, ...command.split(/&&|\|\||[;|\n]/)].map((c) => c.trim()).filter(Boolean);
  if (spec.endsWith(":*")) {
    const prefix = spec.slice(0, -2);
    return parts.some((c) => c === prefix || c.startsWith(`${prefix} `));
  }
  const re = wildcard(spec);
  return parts.some((c) => re.test(c));
}

export function ruleMatches(rule: AgentRule, tool: string, input: Record<string, unknown>, repo?: string): boolean {
  if (rule.repo && rule.repo !== repo) return false;
  if (rule.tool !== tool && !(rule.tool === "Edit" && EDIT_TOOLS.has(tool))) return false;
  if (!rule.spec) return true;
  const str = (k: string): string => (typeof input[k] === "string" ? (input[k] as string) : "");
  if (tool === "Bash") return matchesCommand(rule.spec, str("command"));
  if (rule.spec.startsWith("domain:")) return str("url").includes(rule.spec.slice("domain:".length));
  const path = str("file_path") || str("path") || str("notebook_path");
  const glob = rule.spec.replace(/^(\.\/|~\/|\/+)/, "");
  return new RegExp(`(^|/)${escape(glob).replace(/\*\*\/?/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*")}($|/)`).test(path);
}

export function neverRules(store: Pick<Store, "getKv">): AgentRule[] {
  try {
    const v = JSON.parse(store.getKv(KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? (v as AgentRule[]).filter((r) => typeof r?.tool === "string") : [];
  } catch {
    return [];
  }
}

export const saveNeverRules = (store: Pick<Store, "setKv">, rules: AgentRule[]): void => store.setKv(KEY, JSON.stringify(rules.slice(0, 500)));

export const askedFor = (store: Pick<Store, "getKv">, tool: string, input: Record<string, unknown>, repo?: string): boolean =>
  neverRules(store).some((r) => ruleMatches(r, tool, input, repo));
