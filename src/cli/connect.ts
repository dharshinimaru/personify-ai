/**
 * Step 5: connect. Calls the existing installers (src/daemon/install/*) on the REAL config
 * files, but only after an explicit y/N per agent (default No). Installers back up before
 * modifying and refuse malformed files. Then starts the daemon.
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
  /** Start at login: set up, declined, failed, or not asked (unsupported system, or no login deps). */
  loginItem?: "enabled" | "declined" | "failed" | "unsupported";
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
  io.print("Step 5 of 5 · Connect");
  if (targets.length === 0) {
    io.print("  No supported agent found (looked for ~/.claude, ~/.cursor, ~/.codex). Nothing to connect.");
    result.daemon = "skipped";
    return result;
  }
  io.print("  Personify will add hooks to:");
  for (const t of targets) io.print(`    · ${t.label.padEnd(12)} ${tildify(t.path, env.home)}`);
  io.print("  Your other settings are kept, and each file is backed up first.");
  io.print();
  io.print("  Personify sees each permission prompt. For now it only watches.");
  io.print("  (It also reminds your agent of your rules and red lines, and stops credential access to ask you.)");
  if (!onPath("personify-hook", pathVar)) {
    io.print();
    io.print("  `personify-hook` is not on your PATH, so the hooks can't run yet (your agent keeps working).");
    io.print('  Fix: export PATH="$(npm prefix -g)/bin:$PATH"   (add that line to your shell profile)');
  }
  io.print();
  let agreed = yes;
  while (!agreed) {
    const a = (await io.ask("Add the hooks? [y/n]")).toLowerCase();
    if (a === "y" || a === "yes") agreed = true;
    else if (a === "n" || a === "no" || io.eof()) break;
    else io.print("  Type y to add them, or n to leave your agents as they are.");
  }
  if (!agreed) {
    result.declined.push(...targets.map((t) => t.agent));
    io.print("  Skipped. Your agent settings were not changed.");
  }
  for (const t of agreed ? targets : []) {
    const r = installFor(env, t.agent);
    if (!r.ok) {
      result.failed.push(r);
      io.print(`  ${t.label}: could not add them (file left untouched): ${r.error}`);
    } else {
      result.connected.push(t.agent);
      io.print(`  ${t.label}: ${r.changed ? "added." : "already there."}${r.backupPath ? ` Backup: ${tildify(r.backupPath, env.home)}` : ""}`);
      if (r.nonstandard) for (const l of nonstandardLines(t.label, r.nonstandard, "kept")) io.print(l);
    }
  }

  io.print();
  if (result.connected.length === 0) {
    io.print("  No agent connected, so the daemon was not started.");
    result.daemon = "skipped";
    return result;
  }
  if (login) {
    if (!loginItemSupported(login.platform)) {
      result.loginItem = "unsupported";
      io.print(UNSUPPORTED_LINE);
    } else if (yes || (await io.confirm("  Start personify when you log in?", true))) {
      const r = enableLoginItem(env, login);
      result.loginItem = r.ok ? "enabled" : "failed";
      io.print(r.message);
      // launchd starts the daemon itself; give it a moment so we don't also spawn a second one.
      if (r.ok) for (let i = 0; i < 10 && !(await daemon.isUp(env)); i++) await new Promise((res) => setTimeout(res, 300));
    } else {
      result.loginItem = "declined";
      io.print("  Skipped. Personify won't start by itself after a reboot.");
    }
  }
  const d = await daemon.start(env);
  if (d.alreadyRunning) {
    result.daemon = "already_running";
    io.print(`  Daemon already running on 127.0.0.1:${env.port}.`);
  } else if (d.started) {
    result.daemon = "started";
    io.print(`  Daemon started on 127.0.0.1:${env.port}.`);
  } else {
    result.daemon = "failed";
    io.print(`  Could not start the daemon: ${d.error ?? "unknown error"}. Hooks fail open until it runs.`);
  }
  return result;
}

