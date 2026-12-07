/**
 * Cursor installer: merges personify hook entries into a hooks.json.
 *
 * Safety: every function takes an explicit `hooksPath` (no default to the real
 * home directory). Unexpected shapes are never overwritten (throws, file left
 * untouched, no backup). Existing files are backed up byte-for-byte to a
 * timestamped file before EVERY modification (install and uninstall). Writes
 * are atomic (temp file + rename) and preserve the file mode and symlinks.
 * When nothing needs to change the file is not touched at all.
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { finding, hasMarker, type HookFinding } from "./match.js";

/**
 * Cursor hook events personify subscribes to.
 * Commands are always `personify-hook cursor <eventName>`.
 *
 * Deliberately NOT subscribed: beforeReadFile, afterShellExecution,
 * afterAgentResponse. They would ship file contents / shell output / agent
 * text to the daemon with no benefit.
 */
export const CURSOR_HOOK_EVENTS = [
  "sessionStart",
  "sessionEnd",
  "beforeSubmitPrompt",
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "beforeShellExecution",
  "beforeMCPExecution",
  "afterMCPExecution",
  "afterFileEdit",
  "preCompact",
  "stop",
] as const;

export type CursorHookEvent = (typeof CURSOR_HOOK_EVENTS)[number];

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function personifyCommand(event: string): string {
  return `personify-hook cursor ${event}`;
}

function isPersonify(entry: unknown): boolean {
  return isObj(entry) && hasMarker(entry.command);
}

/** Entries containing `personify-hook` that are not the exact command we write for their event. */
function nonstandardIn(hooks: Json): HookFinding[] {
  const out: HookFinding[] = [];
  for (const [event, list] of Object.entries(hooks)) {
    if (!Array.isArray(list)) continue;
    for (const e of list) {
      if (isPersonify(e) && (e as Json).command !== personifyCommand(event)) out.push(finding(event, (e as Json).command as string));
    }
  }
  return out;
}

function resolveTarget(hooksPath: string): string {
  try {
    return realpathSync(hooksPath); // keep symlinks intact
  } catch {
    return hooksPath;
  }
}

/** Returns null when the file does not exist; throws on unparseable / non-object. */
function load(path: string): { root: Json; mode: number } | null {
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `Refusing to modify ${path}: not valid JSON (${(err as Error).message}). File left untouched.`,
    );
  }
  if (!isObj(parsed)) {
    throw new Error(`Refusing to modify ${path}: root is not a JSON object. File left untouched.`);
  }
  return { root: parsed, mode: statSync(path).mode & 0o777 };
}

function getHooks(root: Json, path: string): Json | undefined {
  const h = root["hooks"];
  if (h === undefined) return undefined;
  if (!isObj(h)) {
    throw new Error(`Refusing to modify ${path}: "hooks" is not an object. File left untouched.`);
  }
  return h;
}

function makeBackup(path: string, mode: number, now: () => Date): string {
  const stamp = now().toISOString().replace(/[:.]/g, "-");
  let backup = `${path}.personify-backup-${stamp}`;
  for (let i = 1; existsSync(backup); i++) backup = `${path}.personify-backup-${stamp}-${i}`;
  copyFileSync(path, backup);
  chmodSync(backup, mode);
  return backup;
}

function writeAtomic(path: string, root: Json, mode: number): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(path)}.personify-tmp-${process.pid}-${Date.now()}`);
  try {
    writeFileSync(tmp, JSON.stringify(root, null, 2) + "\n", { mode });
    chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/**
 * Merge personify command hooks into `hooksPath`, keeping every existing
 * entry in order. Throws (file untouched, no backup) on any unexpected shape.
 * Returns `{ changed: false }` without touching the file when all personify
 * entries are already present. Otherwise backs up the current bytes to
 * `<file>.personify-backup-<timestamp>` before writing.
 *
 * Callers must pass an explicit path. Tests must use a temp file — never
 * the real ~/.cursor/hooks.json.
 */
export function install(
  hooksPath: string,
  opts: { now?: () => Date } = {},
): { changed: boolean; backupPath?: string; nonstandard?: HookFinding[] } {
  if (!hooksPath) throw new Error("hooksPath is required");
  const now = opts.now ?? (() => new Date());
  const path = resolveTarget(hooksPath);

  const loaded = load(path);
  const root: Json = loaded?.root ?? {};
  const mode = loaded?.mode ?? 0o600;
  const hooks: Json = getHooks(root, path) ?? {};
  let changed = false;

  for (const event of CURSOR_HOOK_EVENTS) {
    const current = hooks[event];
    if (current !== undefined && !Array.isArray(current)) {
      throw new Error(
        `Refusing to modify ${path}: hooks.${event} is not an array. File left untouched.`,
      );
    }
    const list: unknown[] = current ?? [];
    if (list.some(isPersonify)) continue;
    list.push({ command: personifyCommand(event) });
    hooks[event] = list;
    changed = true;
  }

  const nonstandard = nonstandardIn(hooks);
  const report = nonstandard.length > 0 ? { nonstandard } : {};
  if (!changed) return { changed: false, ...report };

  root["hooks"] = hooks;
  if (root["version"] === undefined) root["version"] = 1;
  const backupPath = loaded ? makeBackup(path, mode, now) : undefined;
  writeAtomic(path, root, mode);
  return backupPath ? { changed: true, backupPath, ...report } : { changed: true, ...report };
}

/**
 * Remove every entry containing `personify-hook` from `hooksPath` (hand-edited ones
 * included, reported in `removedNonstandard`). Leaves every other hook untouched. No-op (no write, no backup) if the file is missing or has
 * no personify entries.
 */
export function uninstall(
  hooksPath: string,
  opts: { now?: () => Date } = {},
): { changed: boolean; backupPath?: string; removedNonstandard?: HookFinding[] } {
  if (!hooksPath) throw new Error("hooksPath is required");
  const now = opts.now ?? (() => new Date());
  const path = resolveTarget(hooksPath);
  const loaded = load(path);
  if (!loaded) return { changed: false };
  const { root, mode } = loaded;
  const hooks = getHooks(root, path);
  if (!hooks) return { changed: false };
  const removedNonstandard = nonstandardIn(hooks);

  let changed = false;
  for (const key of Object.keys(hooks)) {
    const list = hooks[key];
    if (!Array.isArray(list)) continue;
    const kept = list.filter((entry) => !isPersonify(entry));
    if (kept.length === list.length) continue;
    changed = true;
    if (kept.length > 0) hooks[key] = kept;
    else delete hooks[key];
  }

  if (!changed) return { changed: false };

  const backupPath = makeBackup(path, mode, now);
  writeAtomic(path, root, mode);
  return { changed: true, backupPath, ...(removedNonstandard.length > 0 ? { removedNonstandard } : {}) };
}
