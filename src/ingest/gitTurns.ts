/**
 * What a turn changed according to git, in the repo the agent ran in, so changes made through the shell
 * count too. Paths and sizes only; no file content is read.
 *
 * Live: the tree is snapshotted at the user's prompt and compared at the stop (commits and uncommitted).
 * History: only commits survive, so a past turn is credited with the commits authored while its own
 * commit commands were running.
 */
import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { isReadOnlyBash } from "../engine/activity.js";
import { isForbiddenPath } from "./privacy/forbidden.js";
import type { Episode, SessionHistory } from "./episodes.js";
import { pathOf } from "./episodes.js";
import { rewrittenPath } from "./rewrites.js";

export interface GitFile {
  /** Relative to the directory the agent ran in. */
  path: string;
  /** Characters, estimated from lines (or the size of a new untracked file). */
  added: number;
  removed: number;
  created: boolean;
}

export interface GitSnapshot {
  at: string;
  /** The commit checked out then: it and everything before it is earlier work. */
  head?: string;
  /** Uncommitted files at the time: a size and mtime stamp, and their line counts against HEAD. */
  dirty: Record<string, { stamp: string; added: number; removed: number }>;
}

const CHARS_PER_LINE = 40;
const MAX_DIRTY = 500;
const COMMITS = /\bgit\b[^|;&\n]*\s(commit|cherry-pick|revert|am)\b/;

export const isShellWrite = (tool: string, command: unknown): boolean => /^(Bash|Shell)$/.test(tool) && typeof command === "string" && !!command && !isReadOnlyBash(command);

function git(dir: string, args: string[], timeout: number): string | undefined {
  try {
    return execFileSync("git", ["-C", dir, "-c", "core.quotePath=false", ...args], { encoding: "utf8", timeout, maxBuffer: 20 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
  } catch {
    return undefined;
  }
}

/** Repo-root path to a path under `dir` (`prefix` is dir's place in the repo); undefined outside it or if never read. */
const under = (dir: string, prefix: string, path: string): string | undefined => {
  if (!path.startsWith(prefix)) return undefined;
  const rel = path.slice(prefix.length);
  return rel && !isForbiddenPath(join(dir, rel)).forbidden ? rel : undefined;
};

interface Commit {
  at: number;
  files: GitFile[];
}

/** Commits on any branch since `since`, by author date (a later rebase doesn't move old work into a turn). */
function commitsSince(dir: string, since: number, timeout: number, before?: string): Commit[] {
  const prefix = git(dir, ["rev-parse", "--show-prefix"], timeout)?.trim();
  if (prefix === undefined) return [];
  const out = git(dir, ["log", "--all", "--no-merges", "--no-renames", `--since=${new Date(since - 1000).toISOString()}`, "--format=%x01%aI", "--numstat", "--summary", ...(before ? [`^${before}`] : [])], timeout) ?? "";
  return out.split("\x01").slice(1).map((block) => {
    const [date = "", ...lines] = block.split("\n");
    const created = new Set(lines.flatMap((l) => /^ create mode \d+ (.*)$/.exec(l)?.[1] ?? []));
    const files = lines.flatMap((l): GitFile[] => {
      const m = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(l);
      const path = m ? under(dir, prefix, m[3]!) : undefined;
      return path ? [{ path, added: (Number(m![1]) || 0) * CHARS_PER_LINE, removed: (Number(m![2]) || 0) * CHARS_PER_LINE, created: created.has(m![3]!) }] : [];
    });
    return { at: Date.parse(date), files };
  });
}

/** Author dates are whole seconds. */
const within = (c: Commit, from: number, to: number): boolean => c.at >= Math.floor(from / 1000) * 1000 && c.at <= to;

export function snapshot(dir: string, now: string): GitSnapshot | undefined {
  const prefix = git(dir, ["rev-parse", "--show-prefix"], 800)?.trim();
  const status = prefix === undefined ? undefined : git(dir, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"], 800);
  if (prefix === undefined || status === undefined) return undefined;
  const entries = status.split("\0").filter(Boolean);
  if (entries.length > MAX_DIRTY) return undefined;
  const lines = new Map<string, [number, number]>();
  for (const l of (git(dir, ["diff", "--numstat", "--no-renames", "-z", "HEAD"], 800) ?? "").split("\0")) {
    const [a, r, p] = l.split("\t");
    if (p) lines.set(p, [Number(a) || 0, Number(r) || 0]);
  }
  const dirty: GitSnapshot["dirty"] = {};
  for (const e of entries) {
    const full = e.slice(3);
    const path = under(dir, prefix, full);
    if (!path) continue;
    const size = sizeAndTime(dir, path);
    const n = lines.get(full);
    dirty[path] = { stamp: size.stamp, added: n ? n[0] * CHARS_PER_LINE : e.startsWith("??") ? size.size : 0, removed: n ? n[1] * CHARS_PER_LINE : 0 };
  }
  const head = git(dir, ["rev-parse", "--verify", "-q", "HEAD"], 800)?.trim();
  return { at: now, ...(head ? { head } : {}), dirty };
}

function sizeAndTime(dir: string, path: string): { stamp: string; size: number } {
  try {
    const s = statSync(join(dir, path));
    return { stamp: `${s.size}:${s.mtimeMs}`, size: s.size };
  } catch {
    return { stamp: "gone", size: 0 };
  }
}

/** Files that differ from the snapshot: committed since, or left uncommitted. */
export function changedSince(dir: string, before: GitSnapshot): GitFile[] {
  const now = snapshot(dir, before.at);
  if (!now) return [];
  const out = new Map<string, GitFile>();
  // A file that was already uncommitted and hasn't been touched is earlier work, even if committed now.
  const untouched = (p: string): boolean => before.dirty[p]?.stamp === sizeAndTime(dir, p).stamp;
  for (const c of commitsSince(dir, Date.parse(before.at), 800, before.head)) {
    if (!within(c, Date.parse(before.at), Infinity)) continue;
    for (const f of c.files) if (!untouched(f.path)) out.set(f.path, f);
  }
  for (const [path, d] of Object.entries(now.dirty)) {
    const old = before.dirty[path];
    if (old?.stamp === d.stamp) continue;
    out.set(path, { path, added: Math.max(0, d.added - (old?.added ?? 0)), removed: Math.max(0, d.removed - (old?.removed ?? 0)), created: !old && d.removed === 0 && git(dir, ["ls-files", "--error-unmatch", "--", path], 800) === undefined });
  }
  // Uncommitted before and clean now without a commit: it was put back.
  for (const path of Object.keys(before.dirty)) if (!now.dirty[path] && !out.has(path) && !untouched(path)) out.set(path, { path, added: 0, removed: 0, created: false });
  return [...out.values()];
}

const EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** When the turn's own commit commands were running: a parallel session's commits fall outside. */
const commitSpans = (e: Episode): [number, number][] => {
  const failed = new Set(e.failed ?? []);
  return e.actions.flatMap((a): [number, number][] => {
    const command = (a.input as { command?: unknown } | null)?.command;
    const span = e.ran?.[a.id];
    return !failed.has(a.id) && span?.to && isShellWrite(a.name, command) && COMMITS.test(command as string) ? [[Date.parse(span.from), Date.parse(span.to)]] : [];
  });
};

/** Sets `gitFiles` on each past turn that committed. A directory that is gone or isn't a repo adds nothing. */
export function addGitChanges(history: SessionHistory[]): void {
  const earliest = Math.min(...history.flatMap((s) => s.episodes.map((e) => Date.parse(e.start))).filter(Number.isFinite));
  const logs = new Map<string, Commit[]>();
  for (const s of history) {
    // Files an edit tool changed in earlier turns and nobody has committed yet.
    const pending = new Set<string>();
    for (const e of s.episodes) {
      const edited = new Set(e.actions.filter((a) => EDITS.has(a.name)).flatMap((a) => rewrittenPath(pathOf(a.input) ?? "", e.cwd) ?? []));
      const spans = commitSpans(e);
      if (!e.cwd || !spans.length) {
        for (const p of edited) pending.add(p);
        continue;
      }
      let log = logs.get(e.cwd);
      if (!log) logs.set(e.cwd, (log = commitsSince(e.cwd, earliest, 10_000)));
      const files = new Map<string, GitFile>();
      for (const c of log) {
        if (!spans.some(([from, to]) => within(c, from, to))) continue;
        // Committing an earlier turn's edit is not changing the file again.
        for (const f of c.files) if (edited.has(f.path) || !pending.has(f.path)) files.set(f.path, f);
        for (const f of c.files) pending.delete(f.path);
      }
      if (files.size) e.gitFiles = [...files.values()];
    }
  }
}
