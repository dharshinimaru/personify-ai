/**
 * Daemon API contract. Do not change without asking the owner.
 *
 * The hook shim is dumb on purpose: it forwards the agent's raw hook JSON and
 * prints whatever native output the daemon returns. All agent-specific logic
 * (normalizing input, formatting output) lives in the daemon.
 *
 *   agent ──stdin──▶ personify-hook <agent> <nativeEvent>
 *                         │  POST /event  (EventRequest)
 *                         ▼
 *                      daemon ── normalize ▶ engine ▶ HookAction ── format ▶ NativeHookOutput
 *                         │
 *   agent ◀──stdout/exit── shim prints NativeHookOutput
 *
 * Fail open: if the daemon is down, slow, or errors, the shim exits 0 with no output
 * and the agent continues as if no hook existed.
 */

import type { AgentName, NativeHookOutput } from "./schema.js";

export const DEFAULT_PORT = 47821;

/** POST /event */
export interface EventRequest {
  agent: AgentName;
  /** The agent's native hook event name, e.g. "PreToolUse" or "beforeShellExecution". */
  nativeEvent: string;
  /** The raw JSON the agent passed on stdin. Normalized and redacted by the daemon. */
  payload: unknown;
}

export type EventResponse = NativeHookOutput;

/** GET /health */
export interface HealthResponse {
  ok: true;
  version: string;
  mode: "watch_only" | "active";
}

/**
 * Native events that can change agent behavior. The shim gives these a longer
 * timeout because the engine may run a prediction. Everything else is
 * observe-only and gets the short timeout.
 */
export const DECISION_EVENTS: ReadonlySet<string> = new Set([
  // Claude Code
  "PreToolUse",
  "PermissionRequest",
  "Stop",
  "UserPromptSubmit",
  "SessionStart",
  "PreCompact",
  // Cursor
  "preToolUse",
  "beforeShellExecution",
  "beforeSubmitPrompt",
  "stop",
  "sessionStart",
]);

export const OBSERVE_TIMEOUT_MS = 300;
export const DECISION_TIMEOUT_MS = 5000;
