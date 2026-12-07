import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { redactCommand, scrubDescription } from "./redactCommand.js";
import type { AgentEvent, EventKind, SessionStartSource } from "../../shared/schema.js";

const KINDS: Record<string, EventKind> = {
  SessionStart: "session_start",
  UserPromptSubmit: "prompt_submit",
  PreToolUse: "pre_tool",
  PostToolUse: "post_tool",
  PostToolUseFailure: "post_tool",
  PermissionRequest: "permission_request",
  PreCompact: "pre_compact",
  Stop: "stop",
  SessionEnd: "session_end",
  Notification: "notification",
};

const SOURCES: readonly string[] = ["startup", "resume", "clear", "compact"];

/** Non-sensitive scalar keys kept for any tool. */
const ALLOWED_SCALARS = new Set([
  "file_path",
  "path",
  "pattern",
  "glob",
  "description",
  "subagent_type",
  "run_in_background",
  "timeout",
  "replace_all",
]);

/** Content-bearing keys: dropped, only their length is recorded as `<key>_len`. */
const CONTENT_KEYS = ["content", "old_string", "new_string", "new_source"];
const CONTENT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

const MAX_QUESTION_TEXT = 200;
const MAX_OPTIONS = 20;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v : undefined;

function cap(v: unknown, n = MAX_QUESTION_TEXT): string | undefined {
  const s = str(v);
  return s === undefined ? undefined : s.slice(0, n);
}

function sanitizeQuestions(raw: unknown): unknown[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 10).filter(isObj).map((q) => {
    const out: Record<string, unknown> = {};
    const question = cap(q.question);
    const header = cap(q.header, 100);
    if (question !== undefined) out.question = question;
    if (header !== undefined) out.header = header;
    if (typeof q.multiSelect === "boolean") out.multiSelect = q.multiSelect;
    if (Array.isArray(q.options)) {
      out.options = q.options.slice(0, MAX_OPTIONS).map((o) => {
        if (typeof o === "string") return o.slice(0, MAX_QUESTION_TEXT);
        if (!isObj(o)) return {};
        const opt: Record<string, unknown> = {};
        const label = cap(o.label, 200);
        const description = cap(o.description);
        if (label !== undefined) opt.label = label;
        if (description !== undefined) opt.description = description;
        return opt;
      });
    }
    return out;
  });
}

export function sanitizeToolInput(toolName: string, input: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isObj(input)) return out;

  for (const [k, v] of Object.entries(input)) {
    if (!ALLOWED_SCALARS.has(k)) continue;
    if (k === "description") {
      const d = scrubDescription(toolName, v);
      if (d !== undefined) out[k] = d;
      continue;
    }
    if (typeof v === "string") out[k] = v.slice(0, k === "pattern" ? 200 : 500);
    else if (typeof v === "number" || typeof v === "boolean") out[k] = v;
  }

  if (toolName === "Bash" && typeof input.command === "string") {
    const r = redactCommand(input.command);
    out.command = r.command;
    out.command_truncated = r.truncated;
  }

  if (toolName === "AskUserQuestion") {
    out.questions = sanitizeQuestions(input.questions);
  }

  if (CONTENT_TOOLS.has(toolName)) {
    for (const k of CONTENT_KEYS) {
      if (typeof input[k] === "string") out[`${k}_len`] = (input[k] as string).length;
    }
    if (toolName === "MultiEdit" && Array.isArray(input.edits)) {
      out.edits_count = input.edits.length;
    }
  }
  return out;
}

export function normalizeClaudeCode(
  nativeEvent: string,
  payload: unknown,
  now: () => Date = () => new Date(),
): AgentEvent | null {
  try {
    if (!isObj(payload)) return null;
    const name = str(nativeEvent) ?? str(payload.hook_event_name);
    if (!name) return null;
    const kind = KINDS[name];
    if (!kind) return null;

    const sessionId = str(payload.session_id);
    if (!sessionId) return null;
    const cwd = str(payload.cwd) ?? "";

    const ev: AgentEvent = {
      id: randomUUID(),
      agent: "claude_code",
      kind,
      sessionId,
      timestamp: now().toISOString(),
      cwd,
    };
    const repo = cwd ? basename(cwd) : "";
    if (repo) ev.repo = repo;
    const tp = str(payload.transcript_path);
    if (tp) ev.transcriptPath = tp;

    if (kind === "session_start") {
      const s = payload.source;
      if (typeof s === "string" && SOURCES.includes(s)) ev.source = s as SessionStartSource;
      else ev.source = "startup";
    }

    if (kind === "pre_tool" || kind === "post_tool" || kind === "permission_request") {
      const toolName = str(payload.tool_name);
      if (!toolName) return null;
      ev.tool = { name: toolName, input: sanitizeToolInput(toolName, payload.tool_input) };
    }

    if (name === "PostToolUseFailure") {
      // Only the flags. The error text is never read or stored.
      ev.toolFailed = true;
      ev.interrupted = payload.is_interrupt === true;
    }

    if (kind === "prompt_submit") {
      const len = typeof payload.prompt === "string" ? payload.prompt.length : 0;
      ev.promptSummary = `prompt (${len} chars)`;
    }
    return ev;
  } catch {
    return null;
  }
}
