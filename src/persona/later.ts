/**
 * Did it hold up? When the agent finishes a turn, each call that changed files notes how it left them
 * (git blob ids and short hashes of the lines it added). A day later the background service looks again:
 * kept, edited, reverted or deleted, by whom, in line counts. File content is hashed, never kept.
 *
 * Only repos you included, never a forbidden path (.env, keys, ...).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "../daemon/store.js";
import { changedSince, type GitSnapshot } from "../ingest/gitTurns.js";
import { isForbiddenPath } from "../ingest/privacy/forbidden.js";
import type { V3Record } from "../v3/record.js";
import type { SessionState } from "../v3/session.js";
import type { After, LaterStatus, TouchedFile } from "./types.js";

export const AFTER_MS = 86_400_000;
const DUE_KEY = "after_due";
const MAX_DUE = 500;
const MAX_FILES = 20;
const MAX_LINES = 400;
const MAX_BYTES = 500_000;
/** Records checked per run, so a run stays short. */
export const PER_RUN = 40;
const GONE = "gone";

function git(root: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", root, "-c", "core.quotePath=false", "-c", "core.fsmonitor=false", ...args], { encoding: "utf8", timeout: 2_000, maxBuffer: 10 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
  } catch {
    return undefined;
  }
}

const readable = (root: string, path: string): boolean => !path.startsWith("..") && !isForbiddenPath(join(root, path)).forbidden;
const blobNow = (root: string, path: string): string => (existsSync(join(root, path)) ? (git(root, ["hash-object", "--", path])?.trim() ?? "") : GONE);
const blobAt = (root: string, commit: string, path: string): string | undefined => git(root, ["rev-parse", "--verify", "-q", `${commit}:./${path}`])?.trim() || undefined;

/** One short hash per non-blank line: enough to find the line again, nothing to read. */
const hashLine = (line: string): string => createHash("sha1").update(line.trim()).digest("hex").slice(0, 12);
const significant = (lines: string[]): string[] => lines.filter((l) => l.trim().length > 1);

function fileLines(root: string, path: string): string[] {
  try {
    const f = join(root, path);
    return statSync(f).size <= MAX_BYTES ? readFileSync(f, "utf8").split("\n") : [];
  } catch {
    return [];
  }
}

function touchedFile(root: string, head: string | undefined, path: string): TouchedFile | undefined {
  const after = blobNow(root, path);
  const base = head ? blobAt(root, head, path) : undefined;
  if (!after || after === base || (after === GONE && !base)) return undefined;
  let added: string[] = [];
  if (after !== GONE) {
    added = base
      ? (git(root, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-U0", head!, "--", path]) ?? "").split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.slice(1))
      : fileLines(root, path);
  }
  return { path, after, ...(base ? { base } : {}), added: significant(added).slice(0, MAX_LINES).map(hashLine) };
}

const due = (store: Pick<Store, "getKv">): { id: string; due: string }[] => {
  try {
    const v = JSON.parse(store.getKv(DUE_KEY) || "[]") as unknown;
    return Array.isArray(v) ? (v as { id: string; due: string }[]) : [];
  } catch {
    return [];
  }
};

/** At the end of a turn: how the files each call touched were left. Never throws. */
export function noteTouched(store: Store, st: SessionState & { git?: GitSnapshot }, sessionId: string, root: string, now: string): void {
  try {
    const calls = store.listV3({ sessionId, source: "live", ...(st.promptAt ? { since: st.promptAt } : {}) }).filter((r) => (r.event === "pre_tool" || r.event === "stop") && r.choices !== undefined && !r.after);
    if (!calls.length) return;
    // The turn's own record also covers what was changed through the shell.
    const shell = st.git ? changedSince(root, st.git).map((f) => f.path) : [];
    const head = st.git?.head ?? git(root, ["rev-parse", "--verify", "-q", "HEAD"])?.trim();
    const seen = new Map<string, TouchedFile | undefined>();
    const queue = due(store);
    for (const r of calls) {
      const paths = [...new Set([...(r.files ?? []), ...(r.event === "stop" ? shell : [])])].filter((p) => readable(root, p)).slice(0, MAX_FILES);
      const files = paths.flatMap((p) => {
        if (!seen.has(p)) seen.set(p, touchedFile(root, head, p));
        return seen.get(p) ?? [];
      });
      if (!files.length) continue;
      store.upsertV3({ ...r, touched: { root, ...(head ? { head } : {}), at: now, files } });
      if (!queue.some((d) => d.id === r.id)) queue.push({ id: r.id, due: new Date(Date.parse(now) + AFTER_MS).toISOString() });
    }
    store.setKv(DUE_KEY, JSON.stringify(queue.slice(-MAX_DUE)));
  } catch {
    /* no follow-up for this turn */
  }
}

const AGENT_COMMIT = /co-authored-by:.*\b(claude|cursor|codex|copilot)\b|generated with \[claude code\]|^(claude|cursor|codex)\b/im;

/** Commits since then that left one of the files different from how the agent left it. */
function changingCommits(root: string, since: string, files: TouchedFile[]): { user: number; agent: number } {
  const out = git(root, ["log", "--all", "--no-merges", `--since=${since}`, "--format=%x01%H%x00%an%n%B", "--", ...files.map((f) => f.path)]) ?? "";
  let user = 0;
  let agent = 0;
  for (const block of out.split("\x01").slice(1)) {
    const [sha = "", message = ""] = block.split("\0");
    const changed = files.some((f) => {
      const at = blobAt(root, sha, f.path) ?? GONE;
      return at !== f.after && at !== (f.base ?? GONE);
    }) || (/^this reverts commit/im.test(message) && files.some((f) => (blobAt(root, sha, f.path) ?? GONE) === (f.base ?? GONE)));
    if (!changed) continue;
    if (AGENT_COMMIT.test(message)) agent++;
    else user++;
  }
  return { user, agent };
}

function outcomeOfFile(root: string, f: TouchedFile): { status: LaterStatus; lines: number; kept: number } {
  const now = blobNow(root, f.path);
  const lines = f.added.length;
  if (now === f.after) return { status: "kept", lines, kept: lines };
  if (now === GONE) return { status: "deleted", lines, kept: 0 };
  if (now === f.base) return { status: "reverted", lines, kept: 0 };
  const have = new Map<string, number>();
  for (const h of significant(fileLines(root, f.path)).map(hashLine)) have.set(h, (have.get(h) ?? 0) + 1);
  let kept = 0;
  for (const h of f.added) {
    const n = have.get(h) ?? 0;
    if (n > 0) {
      kept++;
      have.set(h, n - 1);
    }
  }
  // Changed elsewhere in the file with every one of its lines intact is still kept.
  const status: LaterStatus = lines === 0 ? "edited" : kept === lines ? "kept" : kept <= lines * 0.1 ? "reverted" : "edited";
  return { status, lines, kept };
}

/** What became of one record's files, as of now. */
export function judge(store: Pick<Store, "listV3">, r: V3Record, now: Date): After | undefined {
  const t = r.touched;
  if (!t || !existsSync(join(t.root, ".git"))) return undefined;
  const each = t.files.filter((f) => readable(t.root, f.path)).map((f) => outcomeOfFile(t.root, f));
  if (!each.length) return undefined;
  const lines = each.reduce((n, x) => n + x.lines, 0);
  const kept = each.reduce((n, x) => n + x.kept, 0);
  const all = (s: LaterStatus): boolean => each.every((x) => x.status === s);
  const status: LaterStatus = all("kept") ? "kept" : all("deleted") ? "deleted" : all("reverted") ? "reverted" : lines > 0 && kept <= lines * 0.1 ? "reverted" : "edited";
  const commits = changingCommits(t.root, t.at, t.files);
  let by: After["by"];
  if (status !== "kept") {
    by = commits.user && commits.agent ? "both" : commits.agent ? "agent" : commits.user ? "user" : undefined;
    if (!by) {
      // Not committed: it was the agent if Personify saw an agent edit one of these files since.
      const paths = new Set(t.files.map((f) => f.path));
      const again = store.listV3({ since: t.at, source: "live" }).some((x) => x.ts > t.at && x.event === "pre_tool" && x.files?.some((p) => paths.has(p)));
      by = again ? "agent" : "user";
    }
  }
  return { status, ...(by ? { by } : {}), lines, kept, userCommits: commits.user, agentCommits: commits.agent, at: now.toISOString() };
}

/** Looks at what is due. Returns how many records got their answer. Never throws. */
export function checkDue(store: Store, now: Date = new Date(), limit = PER_RUN): number {
  try {
    const queue = due(store);
    const ready = queue.filter((d) => d.due <= now.toISOString()).slice(0, limit);
    if (!ready.length) return 0;
    let answered = 0;
    const done = new Set(ready.map((d) => d.id));
    for (const { id } of ready) {
      try {
        const r = store.getV3(id);
        const after = r && judge(store, r, now);
        if (!r || !after) continue;
        store.upsertV3({ ...r, after });
        answered++;
      } catch {
        /* that one record is given up on */
      }
    }
    store.setKv(DUE_KEY, JSON.stringify(due(store).filter((d) => !done.has(d.id))));
    if (answered) store.setKv("v3_review_stamp", `${now.toISOString()}-after`);
    return answered;
  } catch {
    return 0;
  }
}
