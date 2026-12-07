/**
 * Start personify at login (macOS launchd). The plist is written to <home>/Library/LaunchAgents and
 * loaded with `launchctl bootstrap gui/<uid>` (falling back to `launchctl load -w`). Every launchctl
 * call goes through an injected runner, so tests never touch the real system. The real runner is
 * wired only in the CLI entry (index.ts).
 *
 * Other systems: print one line and carry on (Linux systemd and Windows are not done yet).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { generateLaunchdPlist, LAUNCHD_LABEL } from "../daemon/lifecycle.js";
import { DEFAULT_PORT } from "../shared/api.js";
import type { CliEnv } from "./env.js";

export type LaunchctlRunner = (args: string[]) => { code: number };

export interface LoginItemDeps {
  run: LaunchctlRunner;
  platform?: NodeJS.Platform;
  uid?: number;
}

export const realLoginItem: LoginItemDeps = {
  run: (args) => ({ code: spawnSync("launchctl", args, { stdio: "ignore", timeout: 10_000 }).status ?? 1 }),
};

export const UNSUPPORTED_LINE = "  Starting at login isn't supported on this system yet.";

export const loginItemSupported = (platform: NodeJS.Platform = process.platform): boolean => platform === "darwin";

export const plistPathFor = (env: CliEnv): string => join(env.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);

/** "yes" / "no" for `personify status` (reads the plist file only; never runs launchctl). */
export function startsAtLogin(env: CliEnv, platform: NodeJS.Platform = process.platform): "yes" | "no" | "unsupported" {
  if (!loginItemSupported(platform)) return "unsupported";
  return existsSync(plistPathFor(env)) ? "yes" : "no";
}

const uidOf = (d: LoginItemDeps): number => d.uid ?? process.getuid?.() ?? 501;

export interface LoginItemResult {
  ok: boolean;
  /** Human line for the screen. */
  message: string;
}

export function enableLoginItem(env: CliEnv, deps: LoginItemDeps): LoginItemResult {
  if (!loginItemSupported(deps.platform)) return { ok: false, message: UNSUPPORTED_LINE };
  const path = plistPathFor(env);
  const defaultDir = join(env.home, ".personify");
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      generateLaunchdPlist({
        ...(env.personifyDir !== defaultDir ? { home: env.personifyDir } : {}),
        ...(env.port !== DEFAULT_PORT ? { port: env.port } : {}),
        logFile: join(env.personifyDir, "daemon.log"),
      }),
      { mode: 0o644 },
    );
  } catch (e) {
    return { ok: false, message: `  Could not write the login item: ${(e as Error).message}` };
  }
  const domain = `gui/${uidOf(deps)}`;
  deps.run(["bootout", `${domain}/${LAUNCHD_LABEL}`]); // already loaded from an earlier run: reload cleanly
  if (deps.run(["bootstrap", domain, path]).code === 0 || deps.run(["load", "-w", path]).code === 0) {
    return { ok: true, message: "  Personify will start when you log in." };
  }
  try {
    rmSync(path, { force: true });
  } catch {
    /* ignore */
  }
  return { ok: false, message: "  Could not load the login item (launchctl refused). Personify still runs now; start it by hand after a reboot." };
}

export function disableLoginItem(env: CliEnv, deps: LoginItemDeps): LoginItemResult {
  if (!loginItemSupported(deps.platform)) return { ok: true, message: "" };
  const path = plistPathFor(env);
  if (!existsSync(path)) return { ok: true, message: "  Start at login: nothing to remove." };
  const domain = `gui/${uidOf(deps)}`;
  if (deps.run(["bootout", `${domain}/${LAUNCHD_LABEL}`]).code !== 0) deps.run(["unload", path]);
  try {
    rmSync(path, { force: true });
  } catch (e) {
    return { ok: false, message: `  Could not delete the login item: ${(e as Error).message}` };
  }
  return { ok: true, message: "  Start at login removed." };
}
