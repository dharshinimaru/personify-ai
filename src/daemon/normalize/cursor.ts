import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { redactCommand, scrubDescription } from "./redactCommand.js";
import type { AgentEvent, EventKind } from "../../shared/schema.js";

/**
 * Cursor native hook names → AgentEvent.kind.
 * Permission-gated before* hooks map to permission_request; observational
 * after* tool hooks map to post_tool; afterAgentResponse is notification.
 */
const KINDS: Record<string, EventKind> = {
  sessionStart: "session_start",
  sessionEnd: "session_end",
  beforeSubmitPrompt: "prompt_submit",
  preToolUse: "pre_tool",
  postToolUse: "post_tool",
  postToolUseFailure: "post_tool",
  beforeShellExecution: "permission_request",
  afterShellExecution: "post_tool",
  beforeMCPExecution: "permission_request",
  afterMCPExecution: "post_tool",
  beforeReadFile: "permission_request",
  afterFileEdit: "file_edit",
  preCompact: "pre_compact",
  stop: "stop",
  afterAgentResponse: "notification",
};

/** Non-sensitive scalar keys kept on tool.input. */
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
  "working_directory",
  "sandbox",
  "mcp_server_name",
]);

/** Content-bearing keys: dropped; only `<key>_len` is recorded. */
const CONTENT_KEYS = ["content", "old_string", "new_string", "new_source"];
const CONTENT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "TabWrite"]);

const MAX_SCALAR = 500;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v : undefined;

function firstWorkspaceRoot(payload: Record<string, unknown>): string | undefined {
  const roots = payload.workspace_roots;
  if (!Array.isArray(roots)) return undefined;
  return str(roots[0]);
}

function truncateCommand(command: string): { command: string; command_truncated: boolean } {
  const r = redactCommand(command);
  return { command: r.command, command_truncated: r.truncated };
}

function copyAllowedScalars(toolName: string, input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (!ALLOWED_SCALARS.has(k)) continue;
    if (k === "description") {
      const d = scrubDescription(toolName, v);
      if (d !== undefined) out[k] = d;
      continue;
    }
    if (typeof v === "string") out[k] = v.slice(0, MAX_SCALAR);
    else if (typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  return out;
}

function recordContentLengths(toolName: string, input: Record<string, unknown>, out: Record<string, unknown>): void {
  if (!CONTENT_TOOLS.has(toolName)) return;
  for (const k of CONTENT_KEYS) {
    if (typeof input[k] === "string") out[`${k}_len`] = (input[k] as string).length;
  }
  if (Array.isArray(input.edits)) out.edits_count = input.edits.length;
}

/**
 * Keep structural tool metadata; never copy raw code, prompts, or command output.
 */
export function sanitizeToolInput(toolName: string, input: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isObj(input)) return out;

  Object.assign(out, copyAllowedScalars(toolName, input));

  if ((toolName === "Shell" || toolName === "Bash") && typeof input.command === "string") {
    Object.assign(out, truncateCommand(input.command));
  }

  recordContentLengths(toolName, input, out);
  return out;
}

function toolFromPayload(
  nativeEvent: string,
  payload: Record<string, unknown>,
): { name: string; input: Record<string, unknown> } | null {
  switch (nativeEvent) {
    case "preToolUse":
    case "postToolUse":
    case "postToolUseFailure": {
      const name = str(payload.tool_name);
      if (!name) return null;
      return { name, input: sanitizeToolInput(name, payload.tool_input) };
    }
    case "beforeShellExecution":
    case "afterShellExecution": {
      const input: Record<string, unknown> = {};
      if (typeof payload.command === "string") Object.assign(input, truncateCommand(payload.command));
      if (typeof payload.sandbox === "boolean") input.sandbox = payload.sandbox;
      const cwd = str(payload.cwd);
      if (cwd) input.working_directory = cwd.slice(0, MAX_SCALAR);
      return { name: "Shell", input };
    }
    case "beforeMCPExecution":
    case "afterMCPExecution": {
      const name = str(payload.tool_name) ?? "MCP";
      const input: Record<string, unknown> = {};
      const server = str(payload.mcp_server_name);
      if (server) input.mcp_server_name = server.slice(0, MAX_SCALAR);
      // tool_input / result_json are raw payloads — never keep them.
      return { name, input };
    }
    case "beforeReadFile": {
      const input: Record<string, unknown> = {};
      const path = str(payload.file_path);
      if (path) input.file_path = path.slice(0, MAX_SCALAR);
      return { name: "Read", input };
    }
    case "afterFileEdit": {
      const input: Record<string, unknown> = {};
      const path = str(payload.file_path);
      if (path) input.file_path = path.slice(0, MAX_SCALAR);
      if (Array.isArray(payload.edits)) input.edits_count = payload.edits.length;
      return { name: "Write", input };
    }
    default:
      return null;
  }
}

/**
 * Map a Cursor hook firing to AgentEvent. Returns null for unknown events,
 * missing session id, or any throw — the daemon must fail open.
 *
 * Never keeps raw prompt text, file contents, edit bodies, shell output,
 * MCP results, or agent response text.
 */
export function normalize(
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

    const sessionId = str(payload.conversation_id) ?? str(payload.session_id);
    if (!sessionId) return null;

    const cwd = str(payload.cwd) ?? firstWorkspaceRoot(payload) ?? "";
    const ev: AgentEvent = {
      id: randomUUID(),
      agent: "cursor",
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
      ev.source = "startup";
    }

    const needsTool =
      kind === "pre_tool" ||
      kind === "post_tool" ||
      kind === "permission_request" ||
      kind === "file_edit";
    if (needsTool) {
      const tool = toolFromPayload(name, payload);
      if (!tool) return null;
      ev.tool = tool;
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
