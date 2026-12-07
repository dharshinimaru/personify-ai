/**
 * Starting trust levels from what you already told your agents (init, after consent):
 *  - Claude Code permissions.allow / ask / deny (your settings and each included repo's)
 *  - Cursor's CLI allowlist and denylist
 *  - Codex's approval policy
 *  - sessions you ran in bypass or dontAsk mode, as a vote for autonomy in that repo
 * Only those fields are read. Nothing here switches anything on, and none of it is a label.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { permissionType } from "../daemon/autoAnswer.js";
import { parseAgentRule, type AgentRule } from "../daemon/agentRules.js";
import { credentialEscalation } from "../engine/gate.js";
import type { AuditLog } from "../ingest/privacy/audit.js";
import type { SessionHistory } from "../ingest/episodes.js";
import type { AgentEvent, DecisionType, TrustLevel, TrustSetting } from "../shared/schema.js";
import type { CliEnv } from "./env.js";

/** The categories with a dial. "destructive" is always yours, so it has none. */
export const TRUST_CATEGORIES: DecisionType[] = ["library_choice", "scope", "file_placement", "ask_or_proceed", "done_ness"];
const READ_ONLY = new Set(["Read", "Glob", "Grep", "LS", "NotebookRead", "TodoWrite"]);
const MIN_SESSIONS = 3;

export interface AgentPermissions {
  allow: AgentRule[];
  /** ask and deny together: you want to be involved. */
  never: AgentRule[];
  codexPolicy?: string;
}

function readJson(path: string, audit: AuditLog | null): Record<string, unknown> | undefined {
  try {
    if (!existsSync(path)) return undefined;
    audit?.logFileRead(path, "permission rules");
    const v = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function addPermissions(out: AgentPermissions, file: Record<string, unknown> | undefined, repo?: string): void {
  const p = file?.permissions as Record<string, unknown> | undefined;
  const list = (k: string): AgentRule[] => (Array.isArray(p?.[k]) ? (p![k] as unknown[]).map((r) => parseAgentRule(r, repo)).filter((r): r is AgentRule => r !== null) : []);
  out.allow.push(...list("allow"));
  out.never.push(...list("ask"), ...list("deny"));
}

export function readAgentPermissions(env: CliEnv, includedRepos: string[], audit: AuditLog | null): AgentPermissions {
  const out: AgentPermissions = { allow: [], never: [] };
  addPermissions(out, readJson(env.claudeSettingsPath, audit));
  for (const root of includedRepos) {
    for (const file of ["settings.json", "settings.local.json"]) addPermissions(out, readJson(join(root, ".claude", file), audit), basename(root));
  }
  addPermissions(out, readJson(join(env.cursorDir, "cli-config.json"), audit));
  try {
    const path = join(env.codexDir, "config.toml");
    if (existsSync(path)) {
      audit?.logFileRead(path, "approval policy");
      const m = /^\s*approval_policy\s*=\s*"([\w-]+)"/m.exec(readFileSync(path, "utf8"));
      if (m) out.codexPolicy = m[1]!;
    }
  } catch {
    /* no policy */
  }
  return out;
}

/** The category a rule is about, or null for reads and credentials (never answered anyway). */
export function categoryOf(rule: AgentRule): DecisionType | null {
  if (READ_ONLY.has(rule.tool)) return null;
  const what = (rule.spec ?? "").replace(/:?\*+$/, "").trim();
  const input: Record<string, unknown> = rule.tool === "Bash" ? { command: what } : { file_path: what };
  if (credentialEscalation({ tool: rule.tool, input })) return null;
  if (!what && rule.tool === "Bash") return "ask_or_proceed";
  const event: AgentEvent = { id: "rule", agent: "claude_code", kind: "permission_request", sessionId: "rule", timestamp: "", cwd: "", tool: { name: rule.tool, input } };
  return permissionType(event);
}

/**
 * Allow rules only -> "auto" (may earn it with fewer samples). Ask or deny rules only -> "always_me".
 * Both, or nothing -> "ask". A project's rules, or its bypass sessions, apply to that repo.
 */
export function proposeTrust(perms: AgentPermissions, history: SessionHistory[] = []): TrustSetting[] {
  const tally = new Map<string, { allow: number; never: number }>();
  const count = (rules: AgentRule[], side: "allow" | "never"): void => {
    for (const r of rules) {
      const category = categoryOf(r);
      if (!category || !TRUST_CATEGORIES.includes(category)) continue;
      const key = `${category}\n${r.repo ?? ""}`;
      const t = tally.get(key) ?? { allow: 0, never: 0 };
      t[side]++;
      tally.set(key, t);
    }
  };
  count(perms.allow, "allow");
  count(perms.never, "never");

  const out = new Map<string, TrustSetting>();
  for (const category of TRUST_CATEGORIES) {
    const t = tally.get(`${category}\n`);
    let level: TrustLevel = t ? (t.never === 0 ? "auto" : t.allow === 0 ? "always_me" : "ask") : "ask";
    // Codex "never" asks nothing: a vote for autonomy where your other rules say nothing.
    if (!t && perms.codexPolicy === "never") level = "auto";
    out.set(`${category}\n`, { category, repo: "", level, source: "agent_settings" });
  }
  for (const [key, t] of tally) {
    const [category, repo] = key.split("\n") as [DecisionType, string];
    if (!repo) continue;
    out.set(key, { category, repo, level: t.never === 0 ? "auto" : t.allow === 0 ? "always_me" : "ask", source: "agent_settings" });
  }

  const sessions = new Map<string, { all: number; free: number }>();
  for (const s of history) {
    if (!s.repo) continue;
    const t = sessions.get(s.repo) ?? { all: 0, free: 0 };
    t.all++;
    if (s.modes.some((m) => m === "bypassPermissions" || m === "dontAsk")) t.free++;
    sessions.set(s.repo, t);
  }
  for (const [repo, t] of sessions) {
    if (t.all < MIN_SESSIONS || t.free * 2 <= t.all) continue;
    for (const category of TRUST_CATEGORIES) {
      const key = `${category}\n${repo}`;
      // A written rule outweighs the mode you happened to run in.
      if (!out.has(key) && out.get(`${category}\n`)!.level === "ask") out.set(key, { category, repo, level: "auto", source: "permission_mode" });
    }
  }
  return [...out.values()];
}
