import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { parsePatch } from "./applyPatch.js";
import { redactCommand } from "./redactCommand.js";
import type { AgentEvent, EventKind, SessionStartSource } from "../../shared/schema.js";

/**
 * Codex native hook names → AgentEvent.kind.
 * Events from https://developers.openai.com/codex/hooks
 *
 * Core lifecycle maps 1:1 onto schema kinds. Subagent/interrupt/model-request
 * hooks are observational only (notification). Codex SessionStart `fork` is
 * not in SessionStartSource — mapped to "startup".
 */
const KINDS: Record<string, EventKind> = {
  SessionStart: "session_start",
  SessionEnd: "session_end",
  UserPromptSubmit: "prompt_submit",
  PreToolUse: "pre_tool",
  PostToolUse: "post_tool",
  PermissionRequest: "permission_request",
  PreCompact: "pre_compact",
  PostCompact: "post_compact",
  Stop: "stop",
  SubagentStart: "notification",
  SubagentStop: "notification",
  Interrupt: "notification",
  PreModelRequest: "notification",
  PostModelRequest: "notification",
};

const SOURCES: readonly SessionStartSource[] = ["startup", "resume", "clear", "compact"];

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
]);

const CONTENT_KEYS = ["content", "old_string", "new_string", "new_source"];
const CONTENT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "apply_patch"]);
const COMMAND_TOOLS = new Set(["Bash", "apply_patch"]);

const MAX_SCALAR = 500;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v : undefined;

function truncateCommand(command: string): { command: string; command_truncated: boolean } {
  const r = redactCommand(command);
  return { command: r.command, command_truncated: r.truncated };
}

/**
 * Keep structural tool metadata; never copy raw code, prompts, or tool output.
 */
export function sanitizeToolInput(toolName: string, input: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isObj(input)) return out;

  for (const [k, v] of Object.entries(input)) {
    if (!ALLOWED_SCALARS.has(k)) continue;
    if (typeof v === "string") out[k] = v.slice(0, MAX_SCALAR);
    else if (typeof v === "number" || typeof v === "boolean") out[k] = v;
  }

  if (COMMAND_TOOLS.has(toolName) && typeof input.command === "string") {
    Object.assign(out, truncateCommand(input.command));
  }

  // Read from the whole patch before it is cut down: paths and line counts only.
  if (toolName === "apply_patch" && typeof input.command === "string") out.patch_files = parsePatch(input.command);

  if (CONTENT_TOOLS.has(toolName)) {
    for (const k of CONTENT_KEYS) {
      if (typeof input[k] === "string") out[`${k}_len`] = (input[k] as string).length;
    }
    if (Array.isArray(input.edits)) out.edits_count = input.edits.length;
  }
  return out;
}

/**
 * Map a Codex hook firing to AgentEvent. Returns null for unknown events,
 * missing session id, or any throw — the daemon must fail open.
 *
 * Never keeps raw prompt text, assistant messages, file contents, edit bodies,
 * or tool_response.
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

    const sessionId = str(payload.session_id);
    if (!sessionId) return null;

    const cwd = str(payload.cwd) ?? "";
    const ev: AgentEvent = {
      id: randomUUID(),
      agent: "codex",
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
      if (typeof s === "string" && (SOURCES as readonly string[]).includes(s)) {
        ev.source = s as SessionStartSource;
      } else {
        // Codex also sends "fork"; schema has no fork → treat as a new session.
        ev.source = "startup";
      }
    }

    if (kind === "pre_tool" || kind === "post_tool" || kind === "permission_request") {
      const toolName = str(payload.tool_name);
      if (!toolName) return null;
      ev.tool = { name: toolName, input: sanitizeToolInput(toolName, payload.tool_input) };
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
