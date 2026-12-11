/**
 * Step 3: connect. Calls the existing installers (src/daemon/install/*) on the REAL config files, only
 * after one question (Enter = yes; closed input = no). Installers back up before modifying and refuse
 * malformed files. Then start-at-login and the background service, one line each.
 */
import { delimiter, join } from "node:path";
import { accessSync, constants } from "node:fs";
import { install as installCodex, uninstall as uninstallCodex } from "../daemon/install/codex.js";
import { install as installCursor, uninstall as uninstallCursor } from "../daemon/install/cursor.js";
import { installClaudeCodeHooks, uninstallClaudeCodeHooks } from "../daemon/install/claudeCode.js";
import { tildify } from "../ingest/privacy/paths.js";
import type { AgentName } from "../shared/schema.js";
import type { DaemonControl } from "./daemonControl.js";
import type { HookFinding } from "../daemon/install/match.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";
import { enableLoginItem, loginItemSupported, UNSUPPORTED_LINE, type LoginItemDeps } from "./loginItem.js";

export const STEP3 = "Step 3 of 3 · Connect your agents";

export interface AgentTarget {
  agent: AgentName;
  label: string;
  /** Config file (or directory, for Codex) that will be modified. */
  path: string;
}

export function agentTargets(env: CliEnv, present: Record<AgentName, boolean>): AgentTarget[] {
  const all: AgentTarget[] = [
    { agent: "claude_code", label: "Claude Code", path: env.claudeSettingsPath },
    { agent: "cursor", label: "Cursor", path: env.cursorHooksPath },
    { agent: "codex", label: "Codex", path: env.codexDir },
  ];
  return all.filter((t) => present[t.agent]);
}

export interface InstallOutcome {
  agent: AgentName;
  ok: boolean;
  changed?: boolean;
  backupPath?: string;
  error?: string;
  /** Install: hook commands containing `personify-hook` that aren't ours verbatim; left as they are. */
  nonstandard?: HookFinding[];
  /** Uninstall: such commands, which were removed too (the backup has them). */
  removedNonstandard?: HookFinding[];
}

const findings = (key: "nonstandard" | "removedNonstandard", f: HookFinding[] | undefined) => (f && f.length > 0 ? { [key]: f } : {});

/** Printable lines for hook commands that contain `personify-hook` but aren't the command personify writes. */
export function nonstandardLines(label: string, found: HookFinding[], verb: "kept" | "removed"): string[] {
  const head = verb === "kept"
    ? `  ${label}: found ${found.length} hand-edited personify-hook command${found.length === 1 ? "" : "s"}. Left as they are (disconnect removes them):`
    : `  ${label}: also removed ${found.length} hand-edited personify-hook command${found.length === 1 ? "" : "s"} (restore from the backup if you want them back):`;
  return [head, ...found.map((f) => `    ${f.event}: ${f.command}`)];
}

export function installFor(env: CliEnv, agent: AgentName): InstallOutcome {
  try {
    if (agent === "claude_code") {
      const r = installClaudeCodeHooks(env.claudeSettingsPath);
      return { agent, ok: true, changed: r.changed, ...(r.backupPath ? { backupPath: r.backupPath } : {}), ...findings("nonstandard", r.nonstandard) };
    }
    if (agent === "cursor") {
      const r = installCursor(env.cursorHooksPath);
      return { agent, ok: true, changed: r.changed, ...(r.backupPath ? { backupPath: r.backupPath } : {}), ...findings("nonstandard", r.nonstandard) };
    }
    const r = installCodex(env.codexDir);
    return { agent, ok: true, changed: true, backupPath: join(env.codexDir, "config.toml.personify.bak"), ...findings("nonstandard", r.nonstandard) };
  } catch (e) {
    return { agent, ok: false, error: (e as Error).message };
  }
}

export function uninstallFor(env: CliEnv, agent: AgentName): InstallOutcome {
  try {
    if (agent === "claude_code") {
      const r = uninstallClaudeCodeHooks(env.claudeSettingsPath);
      return { agent, ok: true, changed: r.changed, ...(r.backupPath ? { backupPath: r.backupPath } : {}), ...findings("removedNonstandard", r.removedNonstandard) };
    }
    if (agent === "cursor") {
      const r = uninstallCursor(env.cursorHooksPath);
      return { agent, ok: true, changed: r.changed, ...(r.backupPath ? { backupPath: r.backupPath } : {}), ...findings("removedNonstandard", r.removedNonstandard) };
    }
    const r = uninstallCodex(env.codexDir);
    return { agent, ok: true, changed: r.changed, ...findings("removedNonstandard", r.removedNonstandard) };
  } catch (e) {
    return { agent, ok: false, error: (e as Error).message };
  }
}

export function onPath(bin: string, pathVar: string = process.env.PATH ?? ""): boolean {
  return pathVar.split(delimiter).some((dir) => {
    if (!dir) return false;
    try {
      accessSync(join(dir, bin), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

export interface ConnectResult {
  connected: AgentName[];
  declined: AgentName[];
  failed: InstallOutcome[];
  daemon?: "started" | "already_running" | "failed" | "skipped";
  /** Start at login: set up, failed, or not possible (unsupported system). Absent without login deps. */
  loginItem?: "enabled" | "failed" | "unsupported";
}

/** Which of the detected agents to connect: Enter = all, c = choose, n = none. */
async function chooseAgents(io: Prompter, targets: AgentTarget[]): Promise<AgentTarget[]> {
  const how = targets.length === 1 ? "it" : targets.length === 2 ? "both" : `all ${targets.length === 3 ? "three" : targets.length}`;
  const found = `  ${targets.map((t) => `${t.label} ✓`).join("  ")} found.`;
  if (io.select) {
    const picked = await io.select({
      intro: [`${found}  Connect ${how}?`],
      options: [
        { label: "Yes, connect " + how, value: "all", key: "y" },
        { label: "Choose which", value: "choose", key: "c" },
        { label: "Don't connect", value: "none", key: "n" },
      ],
    });
    if (picked === "all") return targets;
    if (picked !== "choose") return [];
    return (await io.selectMany!({ intro: ["  Which ones?"], options: targets.map((t) => ({ label: t.label, value: t })) })) ?? [];
  }
  for (;;) {
    const a = (await io.ask(`${found}  Connect ${how}? [Enter = yes · c = choose]`)).toLowerCase();
    if (a === "" && io.eof()) return [];
    if (a === "" || a === "y" || a === "yes") return targets;
    if (a === "n" || a === "no") return [];
    if (a === "c") break;
    io.print("  Didn't understand that. Press Enter to connect, c to choose, or n for none.");
  }
  for (;;) {
    const a = (await io.ask('  Which ones? e.g. "claude cursor", or none:')).toLowerCase();
    if (a === "none" || a === "n" || (a === "" && io.eof())) return [];
    const words = a.replace(/claude\s+code/g, "claude").split(/[\s,]+/).filter(Boolean);
    const picked = words.map((w) => targets.find((t) => t.agent === (w === "claude" ? "claude_code" : w)));
    if (words.length && picked.every(Boolean)) return targets.filter((t) => picked.includes(t));
    io.print(`  Didn't understand that. Names: ${targets.map((t) => t.agent.replace("_code", "")).join(", ")}, or none.`);
  }
}

export async function connectStep(
  io: Prompter,
  env: CliEnv,
  present: Record<AgentName, boolean>,
  daemon: DaemonControl,
  pathVar?: string,
  login?: LoginItemDeps,
  /** init --yes: connect every detected agent without asking. */
  yes = false,
): Promise<ConnectResult> {
  const result: ConnectResult = { connected: [], declined: [], failed: [] };
  const targets = agentTargets(env, present);
  io.print(STEP3);
  if (targets.length === 0) {
    io.print("  No Claude Code, Cursor or Codex found on this Mac. Install one, then run: personify init");
    result.daemon = "skipped";
    return result;
  }
  const chosen = yes ? targets : await chooseAgents(io, targets);
  result.declined.push(...targets.filter((t) => !chosen.includes(t)).map((t) => t.agent));
  if (!chosen.length) io.print("  Nothing connected; your agent settings are unchanged. Connect later: personify init");
  for (const t of chosen) {
    const r = installFor(env, t.agent);
    if (!r.ok) {
      result.failed.push(r);
      io.print(`  ✗ ${t.label}: couldn't connect, your file was left as it was (${r.error}). Fix the file, then run: personify init`);
    } else {
      result.connected.push(t.agent);
      io.print(`  ✓ ${t.label} ${r.changed ? "connected" : "was already connected"}${r.backupPath ? `. Old settings saved: ${tildify(r.backupPath, env.home)}` : ""}`);
      if (r.nonstandard) for (const l of nonstandardLines(t.label, r.nonstandard, "kept")) io.print(l);
    }
  }
  if (result.connected.length === 0) {
    result.daemon = "skipped";
    return result;
  }
  if (!onPath("personify-hook", pathVar)) {
    io.print("  ! Your agents can't start Personify yet: it isn't on your PATH. Run, and add to your shell profile:");
    io.print('    export PATH="$(npm prefix -g)/bin:$PATH"');
  }
  if (login) {
    if (!loginItemSupported(login.platform)) {
      result.loginItem = "unsupported";
      io.print(UNSUPPORTED_LINE);
    } else {
      const r = enableLoginItem(env, login);
      result.loginItem = r.ok ? "enabled" : "failed";
      io.print(r.ok ? "  ✓ Starts when you log in" : `  ✗ ${r.message.trim()} Try again: personify init`);
      // launchd starts it itself; give it a moment so we don't also spawn a second one.
      if (r.ok) for (let i = 0; i < 10 && !(await daemon.isUp(env)); i++) await new Promise((res) => setTimeout(res, 300));
    }
  }
  const d = await daemon.start(env);
  result.daemon = d.alreadyRunning ? "already_running" : d.started ? "started" : "failed";
  if (result.daemon === "failed") io.print(`  ✗ The background service didn't start (${d.error ?? "unknown error"}). Your agents work as usual. Run: personify init`);
  else io.print("  ✓ Background service running");
  return result;
}
