/**
 * The one line under Claude Code: `◉ Personify · learning · 14 checked · 1 held`.
 *
 * It runs every time Claude Code redraws, so it reads one small file the background service writes and
 * imports nothing but Node. It never errors, and says nothing when the service isn't running. If you had
 * a status line of your own, yours is run first and this is added after it.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const CACHE_FILE = "statusline.json";
export const ORIGINAL_FILE = "statusline-original.json";
/** What is written into Claude Code's settings: the small hook command, which starts fastest. */
export const STATUS_COMMAND = "personify-hook statusline";

export interface Counts {
  checked: number;
  held: number;
  steered: number;
  sent: number;
}

export interface StatusCache {
  /** The background service that wrote it. */
  pid: number;
  on: boolean;
  /** Local date the day's counts are for. */
  day: string;
  today: Counts;
  sessions: Record<string, Counts>;
}

const dirOf = (): string => process.env.PERSONIFY_HOME || join(homedir(), ".personify");

const readJson = <T>(path: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export const dayOf = (d: Date): string => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

/** Personify's part of the line; "" when there is nothing to show. */
export function segment(cache: StatusCache | undefined, sessionId: string | undefined, now: Date = new Date()): string {
  if (!cache || !Number.isInteger(cache.pid) || cache.pid <= 0 || !alive(cache.pid)) return "";
  const c = (sessionId ? cache.sessions?.[sessionId] : undefined) ?? (cache.day === dayOf(now) ? cache.today : undefined) ?? { checked: 0, held: 0, steered: 0, sent: 0 };
  const parts = ["◉ Personify", cache.on ? "on" : "learning"];
  if (!cache.on) parts.push(`${c.checked} checked`);
  if (c.steered) parts.push(`steered ${c.steered}`);
  if (c.sent) parts.push(`sent back ${c.sent}`);
  if (c.held) parts.push(`${c.held} held`);
  if (cache.on && parts.length === 2) parts.push(`${c.checked} checked`);
  return parts.join(" · ");
}

export function statusLine(input: string, dir: string = dirOf(), now: Date = new Date()): string {
  let sessionId: string | undefined;
  try {
    sessionId = (JSON.parse(input) as { session_id?: string }).session_id;
  } catch {
    sessionId = undefined;
  }
  let mine = "";
  try {
    mine = segment(readJson<StatusCache>(join(dir, CACHE_FILE)), sessionId, now);
  } catch {
    mine = "";
  }
  let theirs = "";
  try {
    const original = readJson<{ command?: string }>(join(dir, ORIGINAL_FILE))?.command;
    if (original && !original.includes(STATUS_COMMAND)) {
      theirs = (spawnSync("/bin/sh", ["-c", original], { input, encoding: "utf8", timeout: 2000 }).stdout ?? "").replace(/\n+$/, "");
    }
  } catch {
    theirs = "";
  }
  return [theirs, mine].filter(Boolean).join(" | ");
}

/** Reads what Claude Code sends and prints the line. */
export async function printStatusLine(): Promise<void> {
  let input = "";
  try {
    if (!process.stdin.isTTY) {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      input = Buffer.concat(chunks).toString("utf8");
    }
  } catch {
    input = "";
  }
  const out = statusLine(input);
  if (out) process.stdout.write(`${out}\n`);
}
