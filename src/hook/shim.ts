#!/usr/bin/env node
/**
 * personify-hook <agent> <nativeEvent>
 *
 * The only code that runs inside an agent's hook. Reads the hook JSON from stdin,
 * forwards it to the local daemon, and prints the daemon's native output.
 *
 * Hard rule: FAIL OPEN. Any error, timeout, or bad response → exit 0, print nothing.
 * Never let this shim break or slow down the user's agent.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  DECISION_EVENTS,
  DECISION_TIMEOUT_MS,
  DEFAULT_PORT,
  OBSERVE_TIMEOUT_MS,
  type EventRequest,
  type EventResponse,
} from "../shared/api.js";
import type { AgentName } from "../shared/schema.js";

const AGENTS: ReadonlySet<string> = new Set(["claude_code", "cursor", "codex"]);
const FAIL_OPEN: EventResponse = { exitCode: 0 };

export interface ShimOptions {
  port?: number;
  timeoutMs?: number;
}

export async function runShim(
  agent: string,
  nativeEvent: string,
  rawInput: string,
  opts: ShimOptions = {},
): Promise<EventResponse> {
  try {
    if (!AGENTS.has(agent) || !nativeEvent) return FAIL_OPEN;

    let payload: unknown;
    try {
      payload = rawInput.trim() ? JSON.parse(rawInput) : {};
    } catch {
      return FAIL_OPEN;
    }

    const port = opts.port ?? Number(process.env.PERSONIFY_PORT ?? DEFAULT_PORT);
    const timeoutMs =
      opts.timeoutMs ?? (DECISION_EVENTS.has(nativeEvent) ? DECISION_TIMEOUT_MS : OBSERVE_TIMEOUT_MS);

    const body: EventRequest = { agent: agent as AgentName, nativeEvent, payload };
    const res = await fetch(`http://127.0.0.1:${port}/event`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return FAIL_OPEN;

    const out = (await res.json()) as Partial<EventResponse>;
    if (out.exitCode !== 0 && out.exitCode !== 2) return FAIL_OPEN;
    return {
      exitCode: out.exitCode,
      stdout: typeof out.stdout === "string" ? out.stdout : undefined,
      stderr: typeof out.stderr === "string" ? out.stderr : undefined,
    };
  } catch {
    return FAIL_OPEN;
  }
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  const [agent = "", nativeEvent = ""] = process.argv.slice(2);
  // `personify-hook statusline`: Claude Code's status line, read from a file so it is quick.
  if (agent === "statusline") {
    try {
      await (await import("../statusline/line.js")).printStatusLine();
    } catch {
      /* print nothing */
    }
    process.exit(0);
  }
  let out: EventResponse = FAIL_OPEN;
  try {
    out = await runShim(agent, nativeEvent, await readStdin());
  } catch {
    out = FAIL_OPEN;
  }
  if (out.stdout) process.stdout.write(out.stdout);
  if (out.stderr) process.stderr.write(out.stderr);
  process.exit(out.exitCode);
}

// realpath: `npm link` runs us through a symlink (e.g. /usr/local/bin/personify-*).
function isEntryPoint(): boolean {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}
const isEntry = isEntryPoint();
if (isEntry) void main();
