import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finding, hasMarker, type HookFinding } from "./match.js";

/**
 * Codex hook events personify observes (watch-only).
 * Commands are always `personify-hook codex <eventName>`.
 * Event list from https://developers.openai.com/codex/hooks
 */
export const CODEX_HOOK_EVENTS = [
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
  "PreCompact",
  "PostCompact",
  "Stop",
  "SubagentStart",
  "SubagentStop",
  "Interrupt",
  "PreModelRequest",
  "PostModelRequest",
] as const;

export type CodexHookEvent = (typeof CODEX_HOOK_EVENTS)[number];

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function personifyCommand(event: string): string {
  return `personify-hook codex ${event}`;
}

export function backupPath(filePath: string): string {
  return `${filePath}.personify.bak`;
}

function isPersonifyHandler(entry: unknown): boolean {
  return isObj(entry) && hasMarker(entry.command);
}

/** Handlers containing `personify-hook` that are not the exact command we write for their event. */
function nonstandardIn(doc: Record<string, unknown>): HookFinding[] {
  const out: HookFinding[] = [];
  const hooks = isObj(doc.hooks) ? doc.hooks : {};
  for (const [event, value] of Object.entries(hooks)) {
    for (const group of asGroupList(value)) {
      if (!isObj(group)) continue;
      const handlers = [group, ...(Array.isArray(group.hooks) ? group.hooks : [])];
      for (const h of handlers) {
        if (isPersonifyHandler(h) && (h as Record<string, unknown>).command !== personifyCommand(event)) {
          out.push(finding(event, (h as Record<string, unknown>).command as string));
        }
      }
    }
  }
  return out;
}

function groupHasPersonify(group: unknown): boolean {
  if (!isObj(group)) return false;
  if (isPersonifyHandler(group)) return true;
  return Array.isArray(group.hooks) && group.hooks.some(isPersonifyHandler);
}

function asGroupList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.slice();
  if (isObj(value)) return [value];
  return [];
}

function backupIfOriginal(path: string): void {
  if (!existsSync(path)) return;
  const bak = backupPath(path);
  if (!existsSync(bak)) copyFileSync(path, bak);
}

function tableName(line: string): string | null {
  const code = (line.split("#")[0] ?? "").trim();
  const m = code.match(/^\[([^\]]+)\]$/);
  return m?.[1] ?? null;
}

function findFeaturesSection(lines: string[]): { header: number; end: number } | null {
  for (let i = 0; i < lines.length; i++) {
    if (tableName(lines[i] ?? "") !== "features") continue;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      if (tableName(lines[j] ?? "") !== null) {
        end = j;
        break;
      }
    }
    return { header: i, end };
  }
  return null;
}

/** Preferred key. Must not match the deprecated `codex_hooks` alias. */
const HOOKS_LINE = /^\s*hooks\s*=/;
const CODEX_HOOKS_LINE = /^\s*codex_hooks\s*=/;

export interface CodexInstallResult {
  /** True when the config already had `[features] hooks = false` and install set it to true. */
  flippedDisabledHooks: boolean;
  /** Hook commands containing `personify-hook` that are not the exact command we write. Left as they are. */
  nonstandard?: HookFinding[];
}

function parseBoolAssign(line: string, key: "hooks" | "codex_hooks"): boolean | null {
  const re = key === "hooks" ? /^\s*hooks\s*=\s*(true|false)\b/i : /^\s*codex_hooks\s*=\s*(true|false)\b/i;
  const m = line.match(re);
  if (!m) return null;
  return m[1]!.toLowerCase() === "true";
}

function readFeatureFlag(toml: string, key: "hooks" | "codex_hooks"): boolean | "absent" {
  const lineRe = key === "hooks" ? HOOKS_LINE : CODEX_HOOKS_LINE;
  const lines = toml.split(/\r?\n/);
  const section = findFeaturesSection(lines);
  if (!section) return "absent";
  for (let i = section.header + 1; i < section.end; i++) {
    const line = lines[i] ?? "";
    if (!lineRe.test(line)) continue;
    const v = parseBoolAssign(line, key);
    return v === null ? "absent" : v;
  }
  return "absent";
}

/** `[features].hooks` value, if any. */
export function readHooksFlag(toml: string): boolean | "absent" {
  return readFeatureFlag(toml, "hooks");
}

/**
 * Set `[features] hooks = <value>` without rewriting the rest of the file.
 * Does not touch `codex_hooks` or any other key.
 */
export function setHooksFlag(toml: string, value: boolean): string {
  const line = `hooks = ${value}`;
  const raw = toml.replace(/\r\n/g, "\n");
  const hadTrailingNl = raw.endsWith("\n") || raw.length === 0;
  const lines = raw.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const section = findFeaturesSection(lines);
  if (!section) {
    const body = lines.length > 0 ? `${lines.join("\n")}\n\n[features]\n${line}\n` : `[features]\n${line}\n`;
    return body;
  }

  let replaced = false;
  for (let i = section.header + 1; i < section.end; i++) {
    if (HOOKS_LINE.test(lines[i] ?? "")) {
      lines[i] = line;
      replaced = true;
      break;
    }
  }
  if (!replaced) {
    let insertAt = section.end;
    while (insertAt > section.header + 1 && (lines[insertAt - 1] ?? "").trim() === "") insertAt--;
    lines.splice(insertAt, 0, line);
  }

  const out = lines.join("\n");
  return hadTrailingNl || !raw ? `${out}\n` : out;
}

function removeFeatureFlag(toml: string, key: "hooks" | "codex_hooks"): string {
  const lineRe = key === "hooks" ? HOOKS_LINE : CODEX_HOOKS_LINE;
  const raw = toml.replace(/\r\n/g, "\n");
  const hadTrailingNl = raw.endsWith("\n");
  const lines = raw.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const section = findFeaturesSection(lines);
  if (!section) return toml;

  const next = lines.filter((_, i) => {
    if (i <= section.header || i >= section.end) return true;
    return !lineRe.test(lines[i] ?? "");
  });

  const empty = findFeaturesSection(next);
  if (empty) {
    const hasAssignment = next.slice(empty.header + 1, empty.end).some((l) => {
      const code = (l.split("#")[0] ?? "").trim();
      return code.length > 0 && !code.startsWith("[") && code.includes("=");
    });
    if (!hasAssignment) {
      next.splice(empty.header, empty.end - empty.header);
      while (next.length > 0 && (next[next.length - 1] ?? "").trim() === "") next.pop();
    }
  }

  const out = next.join("\n").trimEnd();
  if (out.length === 0) return "";
  return hadTrailingNl || raw.endsWith("\n") ? `${out}\n` : out;
}

/**
 * Restore `[features].hooks` to the pre-install value.
 * Drop `codex_hooks` only when it was absent from the original (we inserted it).
 * A `codex_hooks` line the user already had is left unchanged.
 */
function restoreFeatureFlags(current: string, originalToml: string | null): string {
  let next = current;
  const origHooks = originalToml === null ? "absent" : readFeatureFlag(originalToml, "hooks");
  if (origHooks === "absent") next = removeFeatureFlag(next, "hooks");
  else if (readFeatureFlag(next, "hooks") !== origHooks) next = setHooksFlag(next, origHooks);

  const origAlias = originalToml === null ? "absent" : readFeatureFlag(originalToml, "codex_hooks");
  if (origAlias === "absent") next = removeFeatureFlag(next, "codex_hooks");
  return next;
}

function readHooksFile(hooksPath: string): Record<string, unknown> {
  if (!existsSync(hooksPath)) return { hooks: {} };
  const parsed: unknown = JSON.parse(readFileSync(hooksPath, "utf8"));
  if (!isObj(parsed)) throw new Error(`invalid hooks.json: ${hooksPath}`);
  return parsed;
}

function writeJson(path: string, doc: unknown): void {
  writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
}

function mergePersonifyHooks(doc: Record<string, unknown>): Record<string, unknown> {
  const hooks = isObj(doc.hooks) ? { ...doc.hooks } : {};
  for (const event of CODEX_HOOK_EVENTS) {
    const list = asGroupList(hooks[event]);
    if (!list.some(groupHasPersonify)) {
      list.push({
        hooks: [{ type: "command", command: personifyCommand(event) }],
      });
    }
    hooks[event] = list;
  }
  return { ...doc, hooks };
}

function stripPersonifyHooks(doc: Record<string, unknown>): Record<string, unknown> {
  const hooks = isObj(doc.hooks) ? { ...doc.hooks } : {};
  for (const key of Object.keys(hooks)) {
    const list = hooks[key];
    if (!Array.isArray(list)) continue;
    const kept = list
      .map((group) => {
        if (!isObj(group)) return group;
        if (isPersonifyHandler(group)) return null;
        if (!Array.isArray(group.hooks)) return group;
        const handlers = group.hooks.filter((h) => !isPersonifyHandler(h));
        if (handlers.length === 0) return null;
        return { ...group, hooks: handlers };
      })
      .filter((g) => g !== null);
    if (kept.length > 0) hooks[key] = kept;
    else delete hooks[key];
  }
  return { ...doc, hooks };
}

/**
 * Enable Codex hooks in `configDir/config.toml` (`[features] hooks = true`) and
 * merge personify entries into `configDir/hooks.json`. Backs up each original
 * once to `*.personify.bak`.
 *
 * If the user had `hooks = false`, it is set to true and
 * `flippedDisabledHooks` is true so onboarding can say so.
 * Never writes or rewrites `codex_hooks`.
 *
 * Callers must pass an explicit directory. Tests must use a temp dir — never
 * the real ~/.codex.
 */
export function install(configDir: string): CodexInstallResult {
  if (!configDir) throw new Error("configDir is required");
  mkdirSync(configDir, { recursive: true });

  const configPath = join(configDir, "config.toml");
  const hooksPath = join(configDir, "hooks.json");
  const doc = readHooksFile(hooksPath);

  backupIfOriginal(configPath);
  backupIfOriginal(hooksPath);

  const toml = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  const flippedDisabledHooks = readHooksFlag(toml) === false;
  writeFileSync(configPath, setHooksFlag(toml, true), "utf8");
  const merged = mergePersonifyHooks(doc);
  writeJson(hooksPath, merged);
  const nonstandard = nonstandardIn(merged);
  return { flippedDisabledHooks, ...(nonstandard.length > 0 ? { nonstandard } : {}) };
}

/**
 * Remove every handler containing `personify-hook` (hand-edited ones included, reported in
 * `removedNonstandard`) and restore `[features].hooks` to its
 * pre-install value (or drop the key if we added it). Removes `codex_hooks`
 * only when that line was not in the original file.
 */
export function uninstall(configDir: string): { changed: boolean; removedNonstandard?: HookFinding[] } {
  if (!configDir) throw new Error("configDir is required");
  const configPath = join(configDir, "config.toml");
  const hooksPath = join(configDir, "hooks.json");
  let changed = false;
  let removedNonstandard: HookFinding[] = [];

  if (existsSync(hooksPath)) {
    const doc = readHooksFile(hooksPath);
    const stripped = stripPersonifyHooks(doc);
    changed = JSON.stringify(stripped) !== JSON.stringify(doc);
    removedNonstandard = nonstandardIn(doc);
    writeJson(hooksPath, stripped);
  }

  if (existsSync(configPath)) {
    const current = readFileSync(configPath, "utf8");
    const bak = backupPath(configPath);
    const original = existsSync(bak) ? readFileSync(bak, "utf8") : null;
    const next = restoreFeatureFlags(current, original);
    if (next.trim().length === 0 && original === null) unlinkSync(configPath);
    else writeFileSync(configPath, next, "utf8");
  }
  return { changed, ...(removedNonstandard.length > 0 ? { removedNonstandard } : {}) };
}
