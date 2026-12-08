/**
 * Codex edits files with one `apply_patch` call. Its file headers say which files change and its +/- lines
 * how much. Only paths and counts are kept, never a line of the patch.
 */
import { isAbsolute, resolve } from "node:path";
import type { AgentEvent } from "../../shared/schema.js";

export interface PatchFile {
  /** As written in the header; the destination for a moved file. */
  path: string;
  /** Where a moved file was. */
  from?: string;
  op: "Add" | "Update" | "Delete";
  /** Lines and characters added and removed. A deletion carries none: the patch doesn't include them. */
  added: number;
  removed: number;
  addedChars: number;
  removedChars: number;
}

const MAX_FILES = 50;

export function parsePatch(patch: string): PatchFile[] {
  const out: PatchFile[] = [];
  let file: PatchFile | undefined;
  for (const line of patch.split("\n")) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line.trimEnd());
    if (header) {
      if (out.length === MAX_FILES) break;
      file = { op: header[1] as PatchFile["op"], path: header[2]!.trim(), added: 0, removed: 0, addedChars: 0, removedChars: 0 };
      out.push(file);
    } else if (!file) continue;
    else if (line.startsWith("*** Move to: ")) [file.from, file.path] = [file.path, line.slice(13).trim()];
    else if (line.startsWith("*** End Patch")) file = undefined;
    else if (line.startsWith("+")) {
      file.added++;
      file.addedChars += line.length - 1;
    } else if (line.startsWith("-")) {
      file.removed++;
      file.removedChars += line.length - 1;
    }
  }
  return out;
}

/** Each `apply_patch` event as one Write or Edit per file, so it counts like any other agent's edits. */
export function expandPatches(events: AgentEvent[]): AgentEvent[] {
  return events.flatMap((e) => {
    const files = e.tool?.name === "apply_patch" ? (e.tool.input.patch_files as PatchFile[] | undefined) : undefined;
    if (!files?.length) return [e];
    return files.map((f) => {
      const file_path = e.cwd && !isAbsolute(f.path) ? resolve(e.cwd, f.path) : f.path;
      const sizes = f.op === "Add" ? { content_len: f.addedChars } : { new_string_len: f.addedChars, old_string_len: f.removedChars };
      return { ...e, tool: { name: f.op === "Add" ? "Write" : "Edit", input: { file_path, ...sizes, added_lines: f.added, removed_lines: f.removed } } };
    });
  });
}
