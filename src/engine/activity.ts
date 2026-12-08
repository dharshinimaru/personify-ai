/**
 * Session activity since the user's last prompt: did the agent edit/write files or run a command
 * that isn't read-only? Used to keep the done-check off pure Q&A / read-only turns.
 *
 * Reads only sanitized events from the store (tool name, redacted command, file_path).
 */
import type { AgentEvent } from "../shared/schema.js";
import type { Store } from "../daemon/store.js";
import { expandPatches } from "../daemon/normalize/applyPatch.js";

export interface Activity {
  edited: boolean;
  ranCommand: boolean;
  /** file_path values of edits/writes since the last prompt (capped). */
  editedPaths: string[];
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

const READ_ONLY_CMDS = new Set([
  "ls", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep", "rg", "pwd", "which", "whoami", "date", "tree",
  "file", "stat", "du", "df", "sort", "uniq", "diff", "cut", "tr", "basename", "dirname", "realpath", "readlink",
  "less", "more", "type", "cd", "true", "false", "printenv", "uname", "echo", "printf", "test", "[", "nl", "column",
  "jq", "awk", "ag", "fd", "history", "id", "hostname", "sleep", "pushd", "popd", "xxd", "od", "md5", "shasum",
]);
const GIT_READ_ONLY = new Set([
  "status", "log", "diff", "show", "rev-parse", "ls-files", "blame", "describe", "shortlog", "ls-tree",
  "cat-file", "rev-list", "grep", "reflog", "whatchanged", "ls-remote", "name-rev", "merge-base",
]);
const GH_READ_ONLY = /^(pr|issue|run|release|repo)\s+(view|list|diff|checks|status)\b|^(status|api)\b/;

function segmentReadOnly(seg: string): boolean {
  const toks = seg.trim().split(/\s+/).filter(Boolean);
  if (toks.length === 0) return true;
  const first = toks[0]!.replace(/^.*\//, "");
  const rest = toks.slice(1);
  if (first === "git") {
    const sub = rest.find((t) => !t.startsWith("-"));
    if (!sub) return true;
    if (GIT_READ_ONLY.has(sub)) return true;
    const args = rest.slice(rest.indexOf(sub) + 1);
    if (sub === "branch") return args.every((a) => /^(-a|-r|-v|-vv|--list|--show-current|--contains|-l)$/.test(a));
    if (sub === "remote") return args.length === 0 || args[0] === "-v" || args[0] === "show";
    if (sub === "tag") return args.length === 0 || args.includes("--list") || args.includes("-l");
    if (sub === "stash") return args[0] === "list" || args[0] === "show";
    if (sub === "config") return args.some((a) => /^--(get|list|get-all)$/.test(a)) || args[0] === "-l";
    return false;
  }
  if (first === "gh") return GH_READ_ONLY.test(rest.join(" ")) && !rest.includes("--method");
  if (first === "sed") return !rest.some((t) => /^-\w*i/.test(t)); // sed -i edits in place
  if (first === "find") return !rest.some((t) => /^-(delete|exec|execdir|ok|okdir|fprint\w*)$/.test(t));
  if (first === "awk" || first === "jq") return !rest.some((t) => /^-i/.test(t));
  return READ_ONLY_CMDS.has(first);
}

/** True when every part of the (already redacted) command only reads. Unknown commands are not read-only. */
export function isReadOnlyBash(command: unknown): boolean {
  if (typeof command !== "string") return false;
  let c = command.replace(/<redacted>/g, "X").replace(/\d*>&\d+|\d*>\s*\/dev\/null/g, " ");
  if (/>|\$\(|`/.test(c)) return false; // redirection or substitution: could write
  c = c.replace(/\|\|/g, ";").replace(/&&/g, ";");
  return c.split(/[;|&\n\r]+/).every(segmentReadOnly);
}

function isEdit(e: AgentEvent): boolean {
  if (e.kind === "file_edit") return true;
  return (e.kind === "pre_tool" || e.kind === "post_tool") && !!e.tool && EDIT_TOOLS.has(e.tool.name);
}

export function activitySince(events: AgentEvent[]): Activity {
  let start = 0;
  events.forEach((e, i) => {
    if (e.kind === "prompt_submit") start = i + 1;
  });
  const a: Activity = { edited: false, ranCommand: false, editedPaths: [] };
  for (const e of expandPatches(events.slice(start))) {
    if (isEdit(e)) {
      a.edited = true;
      const p = e.tool?.input?.file_path ?? e.tool?.input?.path ?? e.tool?.input?.notebook_path;
      if (typeof p === "string" && a.editedPaths.length < 50) a.editedPaths.push(p);
    } else if ((e.kind === "pre_tool" || e.kind === "post_tool") && e.tool?.name === "Bash") {
      if (!isReadOnlyBash(e.tool.input.command)) a.ranCommand = true;
    }
  }
  return a;
}

export function sessionActivity(store: Store, sessionId: string): Activity {
  try {
    return activitySince(store.listEventsBySession(sessionId));
  } catch {
    return { edited: false, ranCommand: false, editedPaths: [] };
  }
}
