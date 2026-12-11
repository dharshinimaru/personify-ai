/**
 * Claude Code installer: merges personify hook entries into a settings.json.
 *
 * Safety: every function takes an explicit `settingsPath` (no default to the
 * real home directory). Malformed files are never overwritten. Existing files
 * are backed up byte-for-byte before the first modification. Writes are atomic.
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

export const PERSONIFY_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
  "PreCompact",
  "Stop",
  "SessionEnd",
  "Notification",
] as const;

const COMMAND_PREFIX = "personify-hook claude_code ";
const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PermissionRequest"]);

type Json = Record<string, unknown>;

function commandFor(event: string): string {
  return `${COMMAND_PREFIX}${event}`;
}

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function resolveTarget(settingsPath: string): string {
  try {
    return realpathSync(settingsPath); // keep symlinks intact
  } catch {
    return settingsPath;
  }
}

/** Returns null when the file does not exist; throws on unparseable / non-object. */
export function loadSettings(path: string): { root: Json; mode: number } | null {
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
  if (!isObject(parsed)) {
    throw new Error(`Refusing to modify ${path}: root is not a JSON object. File left untouched.`);
  }
  return { root: parsed, mode: statSync(path).mode & 0o777 };
}

function getHooks(root: Json, path: string): Json | undefined {
  const h = root["hooks"];
  if (h === undefined) return undefined;
  if (!isObject(h)) {
    throw new Error(`Refusing to modify ${path}: "hooks" is not an object. File left untouched.`);
  }
  return h;
}

function groupCommands(group: unknown): unknown[] {
  if (isObject(group) && Array.isArray(group["hooks"])) return group["hooks"] as unknown[];
  return [];
}

function isOurs(entry: unknown, exact?: string): boolean {
  if (!isObject(entry) || typeof entry["command"] !== "string") return false;
  const cmd = entry["command"];
  return exact !== undefined ? cmd === exact : hasMarker(cmd);
}

/** Entries containing `personify-hook` that are not the exact command we write for their event. */
function nonstandardIn(hooks: Json): HookFinding[] {
  const out: HookFinding[] = [];
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      for (const e of groupCommands(group)) {
        if (isOurs(e) && (e as Json)["command"] !== commandFor(event)) out.push(finding(event, (e as Json)["command"] as string));
      }
    }
  }
  return out;
}

export function makeBackup(path: string, mode: number, now: () => Date): string {
  const stamp = now().toISOString().replace(/[:.]/g, "-");
  let backup = `${path}.personify-backup-${stamp}`;
  for (let i = 1; existsSync(backup); i++) backup = `${path}.personify-backup-${stamp}-${i}`;
  copyFileSync(path, backup);
  chmodSync(backup, mode);
  return backup;
}

export function writeAtomic(path: string, root: Json, mode: number): void {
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

export function installClaudeCodeHooks(
  settingsPath: string,
  opts: { events?: string[]; now?: () => Date } = {},
): { changed: boolean; backupPath?: string; nonstandard?: HookFinding[] } {
  const events = opts.events ?? [...PERSONIFY_EVENTS];
  const now = opts.now ?? (() => new Date());
  const path = resolveTarget(settingsPath);

  const loaded = loadSettings(path);
  const root: Json = loaded?.root ?? {};
  const mode = loaded?.mode ?? 0o600;

  const existingHooks = getHooks(root, path);
  const hooks: Json = existingHooks ?? {};
  let changed = false;

  for (const event of events) {
    const cmd = commandFor(event);
    const current = hooks[event];
    if (current !== undefined && !Array.isArray(current)) {
      throw new Error(
        `Refusing to modify ${path}: hooks.${event} is not an array. File left untouched.`,
      );
    }
    const groups: unknown[] = current ?? [];
    const present = groups.some((g) => groupCommands(g).some((e) => isOurs(e)));
    if (present) continue;
    const group: Json = {};
    if (TOOL_EVENTS.has(event)) group["matcher"] = "*";
    group["hooks"] = [{ type: "command", command: cmd }];
    groups.push(group);
    hooks[event] = groups;
    changed = true;
  }

  const nonstandard = nonstandardIn(hooks);
  const report = nonstandard.length > 0 ? { nonstandard } : {};
  if (!changed) return { changed: false, ...report };

  root["hooks"] = hooks;
  const backupPath = loaded ? makeBackup(path, mode, now) : undefined;
  writeAtomic(path, root, mode);
  return backupPath ? { changed: true, backupPath, ...report } : { changed: true, ...report };
}

/** Removes every entry containing `personify-hook`, hand-edited ones included, and reports those. */
export function uninstallClaudeCodeHooks(settingsPath: string): { changed: boolean; backupPath?: string; removedNonstandard?: HookFinding[] } {
  const path = resolveTarget(settingsPath);
  const loaded = loadSettings(path);
  if (!loaded) return { changed: false };
  const { root, mode } = loaded;
  const hooks = getHooks(root, path);
  if (!hooks) return { changed: false };

  let changed = false;
  const removedNonstandard = nonstandardIn(hooks);
  for (const event of Object.keys(hooks)) {
    const groups = hooks[event];
    if (!Array.isArray(groups)) continue;
    const kept: unknown[] = [];
    for (const group of groups) {
      const inner = groupCommands(group);
      const filtered = inner.filter((e) => !isOurs(e));
      if (filtered.length === inner.length) {
        kept.push(group);
        continue;
      }
      changed = true;
      if (filtered.length > 0) kept.push({ ...(group as Json), hooks: filtered });
    }
    if (kept.length === groups.length && !changed) continue;
    if (kept.length > 0) hooks[event] = kept;
    else delete hooks[event];
  }

  if (!changed) return { changed: false };
  if (Object.keys(hooks).length === 0) delete root["hooks"];

  const backupPath = makeBackup(path, mode, () => new Date());
  writeAtomic(path, root, mode);
  return { changed: true, backupPath, ...(removedNonstandard.length > 0 ? { removedNonstandard } : {}) };
}

export function isInstalled(settingsPath: string): boolean {
  const path = resolveTarget(settingsPath);
  const loaded = loadSettings(path);
  if (!loaded) return false;
  const hooks = getHooks(loaded.root, path);
  if (!hooks) return false;
  return PERSONIFY_EVENTS.every((event) => {
    const groups = hooks[event];
    return Array.isArray(groups) && groups.some((g) => groupCommands(g).some((e) => isOurs(e)));
  });
}
