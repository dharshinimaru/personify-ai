/** How often something went wrong, by a fixed code. No messages: they could hold paths. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ERROR_CODES } from "./schema.js";
import { readShare, sharingOn } from "./state.js";

export const ERRORS_FILE = "share-errors.json";
export type ErrorCode = (typeof ERROR_CODES)[number];
type ByDay = Record<string, Partial<Record<ErrorCode, number>>>;
const KEEP_DAYS = 14;

/** The background service's diagnostic lines that stand for a failure. */
const LINES: [RegExp, ErrorCode][] = [
  [/^engine timeout\b/, "engine_timeout"],
  [/^engine error\b/, "engine_error"],
  [/^engine invalid\b/, "engine_invalid"],
  [/^permission path failed\b/, "permission_path"],
  [/^auto: record hook failed\b/, "record_hook"],
  [/^hourly check failed\b/, "hourly_check"],
  [/^(dogfood: .*(error|failed)|inbox write failed|away: notification failed|auto: first-answer notification failed)/, "background_check"],
];

export const errorCodeOf = (line: string): ErrorCode | undefined => LINES.find(([re]) => re.test(line))?.[1];

export function readErrors(dir: string): ByDay {
  try {
    return JSON.parse(readFileSync(join(dir, ERRORS_FILE), "utf8")) as ByDay;
  } catch {
    return {};
  }
}

/** Counted only while sharing is on. Never throws. */
export function countError(dir: string, code: ErrorCode | undefined, now: Date = new Date()): void {
  if (!code) return;
  try {
    if (!sharingOn(readShare(dir))) return;
    const all = readErrors(dir);
    const day = now.toISOString().slice(0, 10);
    all[day] = { ...all[day], [code]: (all[day]?.[code] ?? 0) + 1 };
    const kept = Object.fromEntries(Object.entries(all).sort(([a], [b]) => a.localeCompare(b)).slice(-KEEP_DAYS));
    writeFileSync(join(dir, ERRORS_FILE), JSON.stringify(kept), { mode: 0o600 });
  } catch {
    /* counting must never cost anything */
  }
}
