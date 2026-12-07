/**
 * Cursor and Codex permission prompts, in the shape the Claude Code path already uses: the same
 * normalised event, history prior, calibrator and promotion gates, each keyed by agent so trust
 * earned in one never switches on another.
 *
 * Differences the shapes cannot hide:
 *  - Cursor's before* hooks fire for EVERY command, including ones Cursor runs without asking. A
 *    sandboxed command, or one that ran faster than a person could click, says nothing about the
 *    user, so it is not learned from.
 *  - Codex edits arrive as a patch. Only the paths in it are kept.
 */
import type { AgentEvent, AgentName, DecisionType } from "../shared/schema.js";
import { redactCommand } from "./normalize/redactCommand.js";

export const AGENTS: readonly AgentName[] = ["claude_code", "cursor", "codex"];
export const AGENT_NAMES: Record<AgentName, string> = { claude_code: "Claude Code", cursor: "Cursor", codex: "Codex" };

/** Faster than this between Cursor asking the hook and the command finishing: nobody clicked. */
export const MIN_HUMAN_MS = 800;

/** behaviour_modes key for a permission type. Claude Code keeps its own table for the "everywhere" switch. */
export const permissionModeKey = (agent: AgentName, type: DecisionType | string): string =>
  agent === "claude_code" ? `permission:${type}` : `permission@${agent}:${type}`;

export interface Canonical {
  event: AgentEvent;
  /** The payload as the Claude Code path expects it: raw tool_input for the guards, mode, prompt. */
  payload: Record<string, unknown>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

const patchPaths = (patch: string): string[] => [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)].map((m) => (m[1] ?? m[2])!.trim());

const bash = (command: string): Record<string, unknown> => ({ command: redactCommand(command).command });

function jsonObject(v: unknown): Record<string, unknown> {
  if (isObj(v)) return v;
  try {
    const parsed: unknown = JSON.parse(str(v));
    return isObj(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function cursor(event: AgentEvent, p: Record<string, unknown>, native: string): Canonical | null {
  const payload: Record<string, unknown> = { prompt: p.prompt, permission_mode: p.sandbox === true ? "dontAsk" : "default", duration_ms: p.duration };
  const tool = event.tool;
  if (event.kind === "prompt_submit" || event.kind === "stop") return { event, payload };
  if (!tool) return null;
  if (native === "beforeShellExecution") {
    const command = str(p.command);
    return { event: { ...event, tool: { name: "Bash", input: bash(command) } }, payload: { ...payload, tool_input: { command } } };
  }
  if (native === "beforeMCPExecution") return { event, payload: { ...payload, tool_input: jsonObject(p.tool_input) } };
  if (native === "postToolUse" || native === "postToolUseFailure" || native === "afterMCPExecution") {
    const raw = jsonObject(p.tool_input);
    const shell = tool.name === "Shell";
    const denied = p.failure_type === "permission_denied" || p.is_interrupt === true;
    return {
      event: {
        ...event,
        kind: "post_tool",
        tool: shell ? { name: "Bash", input: bash(str(raw.command)) } : { name: tool.name.replace(/^MCP:/, ""), input: tool.input },
        ...(native === "postToolUseFailure" ? { toolFailed: true, ...(denied ? { interrupted: true } : {}) } : {}),
      },
      payload,
    };
  }
  return null;
}

function codex(event: AgentEvent, p: Record<string, unknown>): Canonical | null {
  const payload: Record<string, unknown> = { prompt: p.prompt, permission_mode: p.permission_mode, stop_hook_active: p.stop_hook_active };
  if (event.kind === "prompt_submit" || event.kind === "stop") return { event, payload };
  if (event.kind !== "permission_request" && event.kind !== "post_tool") return null;
  const tool = event.tool;
  if (!tool) return null;
  const raw = isObj(p.tool_input) ? p.tool_input : {};
  if (tool.name === "apply_patch") {
    const paths = patchPaths(str(raw.command));
    const file = paths[0] ?? "";
    return {
      event: { ...event, tool: { name: "Edit", input: file ? { file_path: file } : {} } },
      payload: { ...payload, tool_input: { file_path: paths.join("\n") } },
    };
  }
  if (tool.name === "Bash") {
    const command = Array.isArray(raw.command) ? raw.command.join(" ") : str(raw.command);
    return { event: { ...event, tool: { name: "Bash", input: bash(command) } }, payload: { ...payload, tool_input: { command } } };
  }
  return { event, payload: { ...payload, tool_input: raw } };
}

/** null = nothing the permission path needs from this event. */
export function canonicalPermission(event: AgentEvent, payload: unknown, nativeEvent: string): Canonical | null {
  const p = isObj(payload) ? payload : {};
  if (event.agent === "cursor") return cursor(event, p, nativeEvent);
  if (event.agent === "codex") return codex(event, p);
  return null;
}
