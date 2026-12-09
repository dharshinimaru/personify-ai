/**
 * History as judged work: one record for each agent turn that changed files.
 *
 *  reject  the next message reverts it, says "undo", or corrects it
 *  edit    the user changed one of those files themselves
 *  accept  they moved on without touching them
 *
 * A session's last turn has no next message, so it is left unlabelled unless they edited the files.
 * Paths, sizes and a short summary are kept. File content is only measured, in memory.
 */
import { dirname, extname } from "node:path";
import { isUndo, objectsToWork } from "../engine/feedback.js";
import type { WorkChange, WorkLabel, WorkRecord } from "../engine/behaviour/workTypes.js";
import type { GitFile } from "./gitTurns.js";
import { pathOf, type Episode, type SessionHistory } from "./episodes.js";
import { rewrittenPath } from "./rewrites.js";

export const WORK_TOOLS: ReadonlySet<string> = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const MAX_FILES = 30;

const len = (v: unknown): number => (typeof v === "string" ? v.length : typeof v === "number" ? v : 0);

/** Size of one edit call, from raw input (history) or the sanitized `*_len` fields (live). */
export function sizeOf(tool: string, input: Record<string, unknown>): { added: number; removed: number; created: number } {
  const edits = Array.isArray(input.edits) ? (input.edits as Record<string, unknown>[]) : [];
  const added = len(input.new_string ?? input.new_string_len) + len(input.content ?? input.content_len) + len(input.new_source ?? input.new_source_len) + edits.reduce((n, e) => n + len(e?.new_string), 0);
  const removed = len(input.old_string ?? input.old_string_len) + edits.reduce((n, e) => n + len(e?.old_string), 0);
  return { added, removed, created: tool === "Write" ? 1 : 0 };
}

/** What a past turn changed: its edit tool calls, plus what git shows it committed. */
export const episodeChange = (e: Episode): WorkChange | undefined => {
  const failed = new Set(e.failed ?? []);
  return changeOf(e.actions.filter((a) => !failed.has(a.id)), e.cwd, e.gitFiles);
};

export function changeOf(actions: { name: string; input: unknown }[], cwd: string, gitFiles: GitFile[] = []): WorkChange | undefined {
  const files = new Set<string>();
  let added = 0;
  let removed = 0;
  const created = new Set<string>();
  for (const a of actions) {
    if (!WORK_TOOLS.has(a.name)) continue;
    const raw = pathOf(a.input);
    const path = raw ? rewrittenPath(raw, cwd) : undefined;
    if (!path) continue;
    const s = sizeOf(a.name, (a.input ?? {}) as Record<string, unknown>);
    files.add(path);
    added += s.added;
    removed += s.removed;
    if (s.created) created.add(path);
  }
  // Sizes from the edit calls where there were any; git's for the rest.
  for (const g of gitFiles) {
    if (files.has(g.path)) continue;
    files.add(g.path);
    added += g.added;
    removed += g.removed;
    if (g.created) created.add(g.path);
  }
  if (files.size === 0) return undefined;
  return { files: [...files].slice(0, MAX_FILES), added, removed, created: created.size };
}

/** "src/api/orders.ts" -> "src/api/*" */
export const folderPattern = (path: string): string => (dirname(path) === "." ? `*${extname(path)}` : `${dirname(path)}/*`);

export const patternsOf = (files: string[]): string[] => [...new Set(files.map(folderPattern))];

const lines = (chars: number): number => Math.ceil(chars / 40);

/** "3 files in src/api/* (about +40/-5 lines, 1 written whole)" */
export function summarize(c: WorkChange): string {
  const patterns = patternsOf(c.files);
  const where = patterns.slice(0, 3).join(", ") + (patterns.length > 3 ? ", …" : "");
  return `${c.files.length} file${c.files.length === 1 ? "" : "s"} in ${where} (about +${lines(c.added)}/-${lines(c.removed)} lines${c.created ? `, ${c.created} written whole` : ""})`;
}

export function labelEpisode(e: Episode, files: string[]): WorkLabel | undefined {
  if (e.next !== undefined && (isUndo(e.next) || objectsToWork(e.next))) return "reject";
  const rewritten = new Set((e.rewritten ?? []).map((f) => rewrittenPath(f, e.cwd)));
  if (files.some((f) => rewritten.has(f))) return "edit";
  return e.next !== undefined ? "accept" : undefined;
}

/** Every turn that changed files, oldest first. */
export function workFromHistory(history: SessionHistory[]): WorkRecord[] {
  const out: WorkRecord[] = [];
  const seen = new Set<string>();
  for (const s of history) {
    for (const e of s.episodes) {
      const change = episodeChange(e);
      if (!change) continue;
      const label = labelEpisode(e, change.files);
      const id = `wk:${e.sessionId}:${e.start}`;
      // A resumed session repeats earlier turns in a second file.
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ id, sessionId: e.sessionId, ...(e.repo ? { repo: e.repo } : {}), ts: e.start, ...change, summary: summarize(change), ...(label ? { label } : {}), live: false, source: "history" });
    }
  }
  return out.sort((a, b) => a.ts.localeCompare(b.ts));
}
