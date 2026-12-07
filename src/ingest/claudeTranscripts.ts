/**
 * Claude Code transcript parser. Tolerant and pure: never throws on bad input.
 * Privacy: transcript text lives in memory only; nothing is written to disk.
 * Only reads *.jsonl one directory below the projects root.
 */
import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { ToolResult, ToolUse, Turn } from "../shared/schema.js";

export type { ToolUse, ToolResult, Turn };

/** In-memory parser output: a shared Turn whose tool results also carry capped text. Never persisted. */
export interface ParsedToolResult extends ToolResult {
  /** tool_result text, capped at 600 chars. In memory only. */
  content?: string;
}

export interface ParsedTurn extends Turn {
  toolResults: ParsedToolResult[];
  /** Set on the harness's note that a file changed outside the agent. Only the path is kept. */
  userEdited?: string;
}

const SKIP_TYPES = new Set([
  "file-history-snapshot",
  "queue-operation",
  "attachment",
  "system",
  "ai-title",
  "last-prompt",
  "mode",
  "permission-mode",
]);

const NON_HUMAN_PREFIXES = [
  "<command-name>",
  "<command-message",
  "<local-command",
  "This session is being continued",
  "<system-reminder>",
  "<task-notification",
  "<bash-input",
  "<bash-stdout",
  "<bash-stderr",
  "<user-prompt-submit-hook",
  "Caveat:",
];

function parsePermission(v: unknown): ToolResult["permission"] | undefined {
  if (!v || typeof v !== "object") return undefined;
  const r = v as Record<string, unknown>;
  const decision = r.decision;
  if (decision !== "accept" && decision !== "reject") return undefined;
  let source = "";
  if (typeof r.source === "string") source = r.source;
  else if (r.source && typeof r.source === "object") {
    const o = r.source as Record<string, unknown>;
    const inner = o.type ?? o.source ?? o.name;
    if (typeof inner === "string") source = inner;
  }
  return { decision, source: source.slice(0, 40) };
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * Did the USER refuse this tool use? Claude Code writes a refusal ("No", "No, and tell Claude what to
 * do differently", or Esc at the prompt) as a tool_result with this boilerplate and NO
 * `permissionDecision` on the record, so the accept/reject branch never saw it. Denials by a rule
 * (`permission-rule`), auto mode, or a hook ("Error: Agent wants credential…") are not the user.
 */
const NOT_THE_USER = new Set(["permission-rule", "automode-blocked", "automode-unavailable"]);
export function isUserDenial(denialKind: unknown, text: string): boolean {
  if (typeof denialKind === "string" && NOT_THE_USER.has(denialKind)) return false;
  return /^(User rejected tool use|The user doesn't want to (proceed with this tool use|take this action))/.test(text.trimStart());
}

/** Repo names of personify's own worktrees; their sessions are about building personify, not the user's habits. */
const OWN_WORKTREE = /^(d2-|pi-track-|personify-)/i;
export const isOwnWorktreeRepo = (repo: string | undefined): boolean => !!repo && OWN_WORKTREE.test(repo);

export interface ParseOptions {
  /** Keep turns from personify's own worktrees (d2-*, pi-track-*, personify-*). Default false. */
  includeOwnWorktrees?: boolean;
  /** Cap on tool_result text per result (default 600). Larger values only for the offline ceiling test. */
  maxToolResultChars?: number;
}

function resultText(c: unknown, max = 600): string {
  let t = "";
  if (typeof c === "string") t = c;
  else if (Array.isArray(c)) {
    t = c
      .map((b) =>
        b && typeof b === "object" && typeof (b as Record<string, unknown>).text === "string"
          ? ((b as Record<string, string>).text as string)
          : "",
      )
      .filter(Boolean)
      .join("\n");
  }
  return t.slice(0, max);
}

/** `edited_text_file` attachments: the file name only; any snippet in the record is never looked at. */
function userEditTurn(rec: Record<string, unknown>): ParsedTurn | null {
  const a = rec.attachment as { type?: unknown; filename?: unknown } | undefined;
  if (a?.type !== "edited_text_file" || typeof a.filename !== "string" || rec.isSidechain === true) return null;
  const cwd = str(rec.cwd);
  return {
    sessionId: str(rec.sessionId), uuid: str(rec.uuid), timestamp: str(rec.timestamp), role: "user", text: "",
    toolUses: [], toolResults: [], isHuman: false, cwd, repo: cwd ? basename(cwd) : "", userEdited: a.filename,
  };
}

function parseLine(line: string, maxResult = 600): ParsedTurn | null {
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  const type = rec.type;
  if (type === "attachment") return userEditTurn(rec);
  if (type !== "user" && type !== "assistant") return null;
  if (SKIP_TYPES.has(type) || rec.isSidechain === true) return null;
  const message = rec.message;
  if (!message || typeof message !== "object") return null;
  const content = (message as Record<string, unknown>).content;

  let text = "";
  const toolUses: ToolUse[] = [];
  const toolResults: ParsedToolResult[] = [];
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const b of content) {
      if (!b || typeof b !== "object") continue;
      const block = b as Record<string, unknown>;
      if (block.type === "text" && typeof block.text === "string") {
        parts.push(block.text);
      } else if (block.type === "tool_use") {
        toolUses.push({ id: str(block.id), name: str(block.name), input: block.input });
      } else if (block.type === "tool_result") {
        const content = resultText(block.content, maxResult);
        toolResults.push({
          toolUseId: str(block.tool_use_id),
          isError: block.is_error === true,
          ...(content ? { content } : {}),
          // A refusal by the user, which the record's own permissionDecision does not describe.
          ...(rec.permissionDecision === undefined && isUserDenial(rec.toolDenialKind, resultText(block.content, 120))
            ? { permission: { decision: "reject" as const, source: "user_rejected" } }
            : {}),
        });
      }
      // thinking and other blocks are excluded
    }
    text = parts.join("\n");
  } else {
    return null;
  }

  const permission = parsePermission(rec.permissionDecision);
  if (permission) for (const r of toolResults) r.permission = permission;

  const cwd = str(rec.cwd);
  const trimmed = text.trimStart();
  const isHuman =
    type === "user" &&
    rec.isMeta !== true &&
    toolResults.length === 0 &&
    trimmed.length > 0 &&
    !NON_HUMAN_PREFIXES.some((p) => trimmed.startsWith(p));

  const isQuestion =
    type === "assistant" && (toolUses.some((u) => u.name === "AskUserQuestion") || /\?\s*$/.test(text));

  return {
    sessionId: str(rec.sessionId),
    uuid: str(rec.uuid),
    timestamp: str(rec.timestamp),
    role: type,
    text,
    toolUses,
    toolResults,
    isHuman,
    ...(isQuestion ? { isQuestion: true } : {}),
    cwd,
    repo: cwd ? basename(cwd) : "",
  };
}

const AGENT_EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/**
 * The harness notes "file changed outside the edit tools" for ANY such change, and most are the
 * agent's own shell commands (sed, a script, git, a formatter). A note counts as the user's edit
 * only when the agent's last tool call was not a command, and no command it ran since it edited the
 * file names that file.
 */
function dropAgentOwnChanges(turns: ParsedTurn[]): ParsedTurn[] {
  const lastTool = new Map<string, string>();
  /** session + file -> commands run since the agent edited it. */
  const since = new Map<string, string[]>();
  return turns.filter((t) => {
    if (t.userEdited !== undefined) {
      const commands = since.get(`${t.sessionId}\n${t.userEdited}`);
      if (lastTool.get(t.sessionId) === "Bash") return false;
      return !commands?.some((c) => c.includes(basename(t.userEdited!)));
    }
    if (t.isHuman) lastTool.delete(t.sessionId);
    for (const u of t.toolUses) {
      lastTool.set(t.sessionId, u.name);
      const input = (u.input ?? {}) as Record<string, unknown>;
      if (u.name === "Bash" && typeof input.command === "string") {
        for (const [key, commands] of since) if (key.startsWith(`${t.sessionId}\n`)) commands.push(input.command);
      } else if (AGENT_EDITS.has(u.name) && typeof input.file_path === "string") {
        since.set(`${t.sessionId}\n${input.file_path}`, []);
      }
    }
    return true;
  });
}

export function parseTranscriptText(text: string, opts: ParseOptions = {}): ParsedTurn[] {
  const maxResult = opts.maxToolResultChars ?? 600;
  const turns: ParsedTurn[] = [];
  try {
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const t = parseLine(line, maxResult);
      if (t && (opts.includeOwnWorktrees || !isOwnWorktreeRepo(t.repo))) turns.push(t);
    }
  } catch {
    // tolerate anything
  }
  return dropAgentOwnChanges(turns);
}

export async function parseTranscriptFile(path: string, opts: ParseOptions = {}): Promise<ParsedTurn[]> {
  try {
    return parseTranscriptText(await readFile(path, "utf8"), opts);
  } catch {
    return [];
  }
}

export async function findTranscriptFiles(
  root: string = join(homedir(), ".claude", "projects"),
): Promise<string[]> {
  const out: string[] = [];
  try {
    const dirs = await readdir(root, { withFileTypes: true });
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      try {
        const files = await readdir(join(root, d.name), { withFileTypes: true });
        for (const f of files) {
          if (f.isFile() && f.name.endsWith(".jsonl")) out.push(join(root, d.name, f.name));
        }
      } catch {
        // skip unreadable dir
      }
    }
  } catch {
    // missing root
  }
  return out;
}
