/**
 * Claude Code's `statusLine`. Yours is never replaced without asking: when you add Personify to it, the
 * one you had is saved and still runs first, and disconnecting puts it back exactly.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ORIGINAL_FILE, STATUS_COMMAND } from "../../statusline/line.js";
import { loadSettings, makeBackup, resolveTarget, writeAtomic } from "./claudeCode.js";

export type StatusState = "none" | "ours" | "theirs";

const commandOf = (v: unknown): string => (typeof v === "object" && v !== null && typeof (v as { command?: unknown }).command === "string" ? (v as { command: string }).command : "");
const isOurs = (v: unknown): boolean => commandOf(v).includes(STATUS_COMMAND);

/** Throws on a settings file that can't be read, which is then left alone. */
export function statusState(settingsPath: string): StatusState {
  const root = loadSettings(resolveTarget(settingsPath))?.root;
  const current = root?.statusLine;
  return current === undefined ? "none" : isOurs(current) ? "ours" : "theirs";
}

/** Sets it, or wraps the one that is there. Returns false when it was already set. */
export function addStatusLine(settingsPath: string, dir: string, now: () => Date = () => new Date()): boolean {
  const path = resolveTarget(settingsPath);
  const loaded = loadSettings(path);
  const root = loaded?.root ?? {};
  const current = root.statusLine;
  if (isOurs(current)) return false;
  if (current !== undefined) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, ORIGINAL_FILE), JSON.stringify(current), { mode: 0o600 });
  }
  if (loaded) makeBackup(path, loaded.mode, now);
  root.statusLine = { ...(typeof current === "object" && current !== null ? current : {}), type: "command", command: STATUS_COMMAND };
  writeAtomic(path, root, loaded?.mode ?? 0o600);
  return true;
}

/** Puts back what you had. A status line you've changed since is left as it is. */
export function removeStatusLine(settingsPath: string, dir: string, now: () => Date = () => new Date()): "restored" | "removed" | "untouched" {
  const path = resolveTarget(settingsPath);
  const loaded = loadSettings(path);
  if (!loaded || !isOurs(loaded.root.statusLine)) return "untouched";
  const saved = join(dir, ORIGINAL_FILE);
  let original: unknown;
  try {
    original = existsSync(saved) ? (JSON.parse(readFileSync(saved, "utf8")) as unknown) : undefined;
  } catch {
    original = undefined;
  }
  makeBackup(path, loaded.mode, now);
  if (original === undefined) delete loaded.root.statusLine;
  else loaded.root.statusLine = original;
  writeAtomic(path, loaded.root, loaded.mode);
  // Emptied, so a later wrap can't pick up an old one.
  if (existsSync(saved)) writeFileSync(saved, "{}", { mode: 0o600 });
  return original === undefined ? "removed" : "restored";
}
