/**
 * `personify away [on|off] [--minutes N]`: keep the agent working while you're away.
 * `personify report [--hours N]`: what happened while you were away.
 */
import { existsSync } from "node:fs";
import { openSnapshotStore, openStore } from "../daemon/store.js";
import { awayMinutes, awayModeOn, awaySince, lastStretch, setAwayMinutes, setAwayMode } from "../daemon/away.js";
import { awaySummary, renderAway } from "../daemon/awayReport.js";
import { rework, reworkLine } from "../engine/behaviour/workLive.js";
import type { CliEnv } from "./env.js";

const NOTHING = { lines: ["Nothing here yet. Run `personify init`."], code: 1 };
const when = (iso: string): string => iso.slice(0, 16).replace("T", " ");

export function awayCommand(args: string[], env: CliEnv): { lines: string[]; code: number } {
  const usage = { lines: ["usage: personify away [on|off] [--minutes N]"], code: 1 };
  const at = args.indexOf("--minutes");
  const minutes = at >= 0 ? Number(args[at + 1]) : undefined;
  if (minutes !== undefined && (!Number.isInteger(minutes) || minutes < 1)) return usage;
  const [sub, ...rest] = at >= 0 ? args.filter((_, i) => i !== at && i !== at + 1) : args;
  if (rest.length || (sub !== undefined && sub !== "on" && sub !== "off")) return usage;
  if (!existsSync(env.dbPath)) return NOTHING;

  const store = openStore(env.dbPath);
  try {
    if (minutes !== undefined) setAwayMinutes(store, minutes);
    if (sub) setAwayMode(store, sub === "on");
    const n = awayMinutes(store);
    const lines = awayModeOn(store)
      ? [
          `Away mode is on. After ${n} minutes without a message from you, anything that needs you is denied and queued instead of waiting.`,
          "Nothing queued is ever run. See it with `personify inbox`; turn this off with `personify away off`.",
        ]
      : [`Away mode is off: prompts wait for you as usual. You count as away after ${n} minutes (for the report). Turn on with \`personify away on\`.`];
    return { lines, code: 0 };
  } finally {
    store.close();
  }
}

export function reportCommand(args: string[], env: CliEnv, now: Date = new Date()): { lines: string[]; code: number } {
  const at = args.indexOf("--hours");
  const hours = at >= 0 ? Number(args[at + 1]) : undefined;
  if (hours !== undefined && !(hours > 0)) return { lines: ["usage: personify report [--hours N]"], code: 1 };
  if (!existsSync(env.dbPath)) return NOTHING;
  const store = openSnapshotStore(env.dbPath);
  try {
    const ongoing = awaySince(store, now);
    const stretch = lastStretch(store);
    const [from, to, title] =
      hours === undefined && ongoing
        ? [ongoing, now.toISOString(), `since your last message (${when(ongoing)} UTC)`]
        : hours === undefined && stretch
          ? [stretch.from, stretch.to, `your last time away (${when(stretch.from)} to ${when(stretch.to)} UTC)`]
          : [new Date(now.getTime() - (hours ?? 24) * 3_600_000).toISOString(), now.toISOString(), `the last ${hours ?? 24} hours (times in UTC)`];
    return { lines: ["personify report", "", `  While you were away: ${title}`, "", ...renderAway(awaySummary(store, env.personifyDir, from, to)), "", `  ${reworkLine(rework(store.listWork(), now.getTime()))}`], code: 0 };
  } finally {
    store.close();
  }
}
