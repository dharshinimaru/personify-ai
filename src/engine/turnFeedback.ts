/**
 * Live capture, only for repos the user included at init: was the next message about autonomy, and
 * did files the agent edited change again before it arrived? Counts and repo-relative paths only.
 *
 * At each stop the agent's edited files are stamped (git diff --numstat, size, mtime); at the next
 * prompt they are stamped again and compared. No content is read or kept.
 */
import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import type { AgentEvent, TurnFeedback } from "../shared/schema.js";
import type { Store } from "../daemon/store.js";
import { isRepoIncluded } from "../ingest/privacy/ignore.js";
import { isForbiddenPath } from "../ingest/privacy/forbidden.js";
import { relPath } from "../ingest/episodes.js";
import { sessionActivity } from "./activity.js";
import { metaFeedback } from "./feedback.js";

const MAX_FILES = 30;
const snapKey = (sessionId: string): string => `turn_files:${sessionId}`;

export function consented(store: Store, root: string | undefined): boolean {
  const included = store.getSettings()?.includedRepos ?? [];
  return !!root && (included.includes(root) || isRepoIncluded(basename(root), included));
}

function stamp(root: string, paths: string[]): Record<string, string> {
  let numstat = "";
  try {
    numstat = execFileSync("git", ["-C", root, "diff", "--numstat", "--", ...paths], { encoding: "utf8", timeout: 800, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    /* not a git repo: size and mtime still work */
  }
  const lines = new Map(numstat.split("\n").flatMap((l) => (l.split("\t").length === 3 ? [[l.split("\t")[2]!, l] as const] : [])));
  const out: Record<string, string> = {};
  for (const p of paths) {
    let file = "gone";
    try {
      const s = statSync(isAbsolute(p) ? p : join(root, p));
      file = `${s.size}:${s.mtimeMs}`;
    } catch {
      /* deleted */
    }
    out[p] = `${lines.get(p) ?? ""}|${file}`;
  }
  return out;
}

/** At stop: remember how the agent left the files it edited this turn. */
export function stampAgentFiles(store: Store, event: AgentEvent, root: string | undefined): void {
  if (!consented(store, root)) return;
  const edited = sessionActivity(store, event.sessionId).editedPaths;
  const paths = [...new Set(edited.map((p) => relPath(p, root!)))].filter((p) => !isAbsolute(p) && !isForbiddenPath(join(root!, p)).forbidden).slice(0, MAX_FILES);
  store.setKv(snapKey(event.sessionId), paths.length ? JSON.stringify(stamp(root!, paths)) : "");
}

/** At the next prompt: one record about the turn that just ended. Returns the files changed since the agent left them. */
export function recordTurnFeedback(store: Store, event: AgentEvent, prompt: unknown, root: string | undefined): string[] {
  if (!consented(store, root)) return [];
  const saved = store.getKv(snapKey(event.sessionId));
  const meta = metaFeedback(prompt)?.kind;
  if (!saved && !meta) return [];
  const before = saved ? (JSON.parse(saved) as Record<string, string>) : {};
  const agentFiles = Object.keys(before);
  const after = agentFiles.length ? stamp(root!, agentFiles) : {};
  const f: TurnFeedback = {
    id: `tf:${event.id}`,
    sessionId: event.sessionId,
    timestamp: event.timestamp,
    ...(event.repo ? { repo: event.repo } : {}),
    ...(meta ? { meta } : {}),
    agentFiles,
    userChanged: agentFiles.filter((p) => before[p] !== after[p]),
  };
  store.insertTurnFeedback(f);
  store.setKv(snapKey(event.sessionId), "");
  return f.userChanged;
}
