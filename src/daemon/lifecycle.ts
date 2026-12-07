/**
 * Daemon lifecycle (Track B): pidfile, log file, start/stop/status, launchd plist.
 * Files live in ~/.personify (or $PERSONIFY_HOME). Nothing here installs anything.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PORT, type HealthResponse } from "../shared/api.js";
import { personifyHome } from "./store.js";

export const LAUNCHD_LABEL = "dev.personify.daemon";
export const MAX_LOG_BYTES = 5 * 1024 * 1024;

export const pidPath = (): string => join(personifyHome(), "daemon.pid");
export const logPath = (): string => join(personifyHome(), "daemon.log");
export const currentPort = (): number => Number(process.env.PERSONIFY_PORT ?? DEFAULT_PORT);

function ensureHome(): void {
  mkdirSync(personifyHome(), { recursive: true, mode: 0o700 });
}

// ─── pidfile ──────────────────────────────────────────────────────────

export function readPid(): number | undefined {
  try {
    const n = Number.parseInt(readFileSync(pidPath(), "utf8").trim(), 10);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // exists, not ours to signal
  }
}

/** Guards against pid reuse: only treat a live pid as ours if it is a personify daemon. */
export function isPersonifyDaemon(pid: number): boolean {
  try {
    const cmd = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return /daemon[\\/](server|cli)\.[jt]s/.test(cmd);
  } catch {
    return false;
  }
}

export function removePidfile(onlyIfPid?: number): void {
  try {
    if (onlyIfPid !== undefined && readPid() !== onlyIfPid) return;
    unlinkSync(pidPath());
  } catch {
    /* already gone */
  }
}

/** Exclusively create the pidfile. Throws if a live personify daemon already owns it. */
export function acquirePidfile(pid: number = process.pid): void {
  ensureHome();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(pidPath(), String(pid), { flag: "wx", mode: 0o600 });
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const existing = readPid();
      if (existing && existing !== pid && isAlive(existing) && isPersonifyDaemon(existing)) {
        throw new Error(`daemon already running (pid ${existing})`);
      }
      removePidfile(); // stale
    }
  }
  throw new Error("could not acquire pidfile");
}

// ─── log ──────────────────────────────────────────────────────────────

/** Open the log for appending (0600). Rotates once past MAX_LOG_BYTES. */
export function openLog(): number {
  ensureHome();
  const p = logPath();
  try {
    if (existsSync(p) && statSync(p).size > MAX_LOG_BYTES) renameSync(p, `${p}.1`);
  } catch {
    /* best effort */
  }
  const fd = openSync(p, "a", 0o600);
  try {
    chmodSync(p, 0o600);
  } catch {
    /* best effort */
  }
  return fd;
}

// ─── status / start / stop ────────────────────────────────────────────

export interface DaemonStatus {
  running: boolean;
  pid?: number;
  port: number;
  /** pidfile points at a dead (or non-personify) process */
  stalePidfile: boolean;
  health?: HealthResponse;
  pidfile: string;
  log: string;
}

export async function fetchHealth(port: number, timeoutMs = 500): Promise<HealthResponse | undefined> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return undefined;
    const body = (await r.json()) as Partial<HealthResponse>;
    return body.ok === true ? (body as HealthResponse) : undefined;
  } catch {
    return undefined;
  }
}

export async function daemonStatus(): Promise<DaemonStatus> {
  const port = currentPort();
  const pid = readPid();
  const owned = pid !== undefined && isAlive(pid) && isPersonifyDaemon(pid);
  const health = owned ? await fetchHealth(port) : undefined;
  return {
    running: owned,
    pid: owned ? pid : undefined,
    port,
    stalePidfile: pid !== undefined && !owned,
    health,
    pidfile: pidPath(),
    log: logPath(),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(
  cond: () => boolean | Promise<boolean>,
  timeoutMs: number,
  stepMs = 50,
  abort?: () => boolean,
): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await cond()) return true;
    if (abort?.()) return false;
    await sleep(stepMs);
  }
  return cond();
}

/** The server entry next to this file; `tsx` is used when running from TypeScript sources. */
export function serverEntry(): { path: string; execArgv: string[] } {
  const here = fileURLToPath(import.meta.url);
  const ts = extname(here) === ".ts";
  return { path: join(dirname(here), ts ? "server.ts" : "server.js"), execArgv: ts ? ["--import", "tsx"] : [] };
}

export interface StartResult {
  ok: boolean;
  pid?: number;
  message: string;
}

export async function startDaemon(opts: { timeoutMs?: number } = {}): Promise<StartResult> {
  const st = await daemonStatus();
  if (st.running) return { ok: true, pid: st.pid, message: `already running (pid ${st.pid})` };
  if (st.stalePidfile) removePidfile();

  const { path, execArgv } = serverEntry();
  const fd = openLog();
  try {
    const child = spawn(process.execPath, [...execArgv, path], {
      detached: true,
      stdio: ["ignore", fd, fd],
      env: process.env,
    });
    let exitCode: number | null | undefined;
    child.once("exit", (code) => {
      exitCode = code ?? -1;
    });
    child.unref();
    // Healthy only if OUR child is alive and answering: a stranger on the port must not count.
    const up = await waitFor(
      async () => exitCode === undefined && (await fetchHealth(currentPort())) !== undefined,
      opts.timeoutMs ?? 5000,
      50,
      () => exitCode !== undefined,
    );
    if (exitCode !== undefined) {
      return { ok: false, message: `daemon exited immediately (code ${exitCode}); see ${logPath()}` };
    }
    if (!up) {
      return { ok: false, message: `daemon did not become healthy on 127.0.0.1:${currentPort()}; see ${logPath()}` };
    }
    return { ok: true, pid: readPid() ?? child.pid, message: `started (pid ${readPid() ?? child.pid})` };
  } catch (e) {
    return { ok: false, message: `failed to start: ${(e as Error).message}` };
  } finally {
    closeSync(fd);
  }
}

export interface StopResult {
  ok: boolean;
  message: string;
}

export async function stopDaemon(): Promise<StopResult> {
  const pid = readPid();
  if (pid === undefined) return { ok: true, message: "not running" };
  if (!isAlive(pid)) {
    removePidfile();
    return { ok: true, message: "not running (removed stale pidfile)" };
  }
  if (!isPersonifyDaemon(pid)) {
    // Never signal an unrelated process that happens to reuse the pid.
    removePidfile();
    return { ok: true, message: `not running (pidfile pointed at unrelated process ${pid}; left it alone)` };
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch (e) {
    return { ok: false, message: `could not signal pid ${pid}: ${(e as Error).message}` };
  }
  if (await waitFor(() => !isAlive(pid), 4000)) {
    removePidfile();
    return { ok: true, message: `stopped (pid ${pid})` };
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* gone */
  }
  const dead = await waitFor(() => !isAlive(pid), 1000);
  if (dead) removePidfile();
  return dead ? { ok: true, message: `killed (pid ${pid}) after SIGTERM was ignored` } : { ok: false, message: `pid ${pid} would not exit` };
}

// ─── launchd ──────────────────────────────────────────────────────────

const xml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

export interface PlistOptions {
  label?: string;
  nodePath?: string;
  serverPath?: string;
  logFile?: string;
  /** Written as PERSONIFY_HOME only when non-default. */
  home?: string;
  port?: number;
}

export function launchdPlistPath(label = LAUNCHD_LABEL): string {
  return join(process.env.HOME ?? "", "Library", "LaunchAgents", `${label}.plist`);
}

/** Pure generator. Returns the plist text; does not write or load anything. */
export function generateLaunchdPlist(o: PlistOptions = {}): string {
  const label = o.label ?? LAUNCHD_LABEL;
  const node = o.nodePath ?? process.execPath;
  const server = o.serverPath ?? serverEntry().path;
  const log = o.logFile ?? logPath();
  const env: Array<[string, string]> = [];
  if (o.home) env.push(["PERSONIFY_HOME", o.home]);
  if (o.port !== undefined) env.push(["PERSONIFY_PORT", String(o.port)]);
  const envBlock = env.length
    ? `  <key>EnvironmentVariables</key>\n  <dict>\n${env
        .map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`)
        .join("\n")}\n  </dict>\n`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(node)}</string>
    <string>${xml(server)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
${envBlock}</dict>
</plist>
`;
}
