/**
 * Per-repo opt-out. A repo is opted out when either:
 *   - a `.personify-off` file sits in the repo root (or any directory between the event's cwd and the root), or
 *   - its path (or a parent) is listed in `<.personify>/paused-repos.json` (`personify pause --repo <path>`).
 *
 * The daemon checks this before it stores, decides on, or reports anything for an event.
 * Never throws: on any error the repo counts as NOT opted out only for missing files; a read
 * failure of an existing pause list is also treated as not opted out (the hook must stay fail-open).
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

export const OPT_OUT_FILE = ".personify-off";
export const PAUSED_REPOS_FILE = "paused-repos.json";

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

export const pausedReposPath = (personifyDir: string): string => join(personifyDir, PAUSED_REPOS_FILE);

export function readPausedRepos(personifyDir: string): string[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(pausedReposPath(personifyDir), "utf8"));
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

/** Adds `repoPath` (resolved to its real path) to the pause list. */
export function pauseRepo(personifyDir: string, repoPath: string): { path: string; added: boolean } {
  const path = real(repoPath);
  const current = readPausedRepos(personifyDir);
  if (current.includes(path)) return { path, added: false };
  mkdirSync(personifyDir, { recursive: true, mode: 0o700 });
  const file = pausedReposPath(personifyDir);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify([...current, path], null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
  return { path, added: true };
}

/** True when events from `cwd` must be answered allow and logged nowhere. */
export function isOptedOut(cwd: string | undefined, personifyDir: string): boolean {
  try {
    if (!cwd) return false;
    const start = real(cwd);
    const inside = (root: string): boolean => start === root || start.startsWith(root.endsWith(sep) ? root : root + sep);
    if (readPausedRepos(personifyDir).some(inside)) return true;
    for (let dir = start; ; dir = dirname(dir)) {
      if (existsSync(join(dir, OPT_OUT_FILE))) return true;
      if (existsSync(join(dir, ".git"))) return false; // repo root: stop here
      if (dirname(dir) === dir) return false;
    }
  } catch {
    return false;
  }
}
