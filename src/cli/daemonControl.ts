/**
 * Start / stop / probe the local daemon. The daemon is spawned detached with HOME pointed at
 * env.home, so its store lands in the same ~/.personify the CLI is using. Stop only ever
 * signals the pid we recorded, and only while that port still answers /health as personify.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HealthResponse } from "../shared/api.js";
import type { CliEnv } from "./env.js";

export interface DaemonControl {
  isUp(env: CliEnv): Promise<boolean>;
  start(env: CliEnv): Promise<{ started: boolean; alreadyRunning?: boolean; error?: string }>;
  stop(env: CliEnv): Promise<{ stopped: boolean }>;
}

export const pidFile = (env: CliEnv): string => join(env.personifyDir, "daemon.pid");

export async function probeHealth(port: number, timeoutMs = 800): Promise<HealthResponse | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return undefined;
    const body = (await res.json()) as Partial<HealthResponse>;
    return body.ok === true ? (body as HealthResponse) : undefined;
  } catch {
    return undefined;
  }
}

function daemonEntry(): string {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "daemon");
  const js = join(dir, "server.js");
  return existsSync(js) ? js : join(dir, "server.ts");
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export const realDaemon: DaemonControl = {
  async isUp(env) {
    return (await probeHealth(env.port)) !== undefined;
  },

  async start(env) {
    if (await probeHealth(env.port)) return { started: false, alreadyRunning: true };
    try {
      const child = spawn(process.execPath, [...process.execArgv, daemonEntry()], {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, HOME: env.home, USERPROFILE: env.home, PERSONIFY_PORT: String(env.port) },
      });
      child.on("error", () => {});
      child.unref();
      if (child.pid) {
        mkdirSync(env.personifyDir, { recursive: true, mode: 0o700 });
        writeFileSync(pidFile(env), String(child.pid), { mode: 0o600 });
      }
    } catch (e) {
      return { started: false, error: (e as Error).message };
    }
    for (let i = 0; i < 25; i++) {
      await sleep(120);
      if (await probeHealth(env.port)) return { started: true };
    }
    return { started: false, error: "daemon did not answer on 127.0.0.1 in time" };
  },

  async stop(env) {
    let pid: number | undefined;
    try {
      pid = Number(readFileSync(pidFile(env), "utf8").trim());
    } catch {
      return { stopped: false };
    }
    let stopped = false;
    if (Number.isInteger(pid) && pid > 1 && (await probeHealth(env.port))) {
      try {
        process.kill(pid, "SIGTERM");
        stopped = true;
      } catch {
        /* already gone */
      }
    }
    try {
      rmSync(pidFile(env), { force: true });
    } catch {
      /* ignore */
    }
    return { stopped };
  },
};
