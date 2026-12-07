import type { HookAction, NativeHookOutput } from "../../shared/schema.js";

const NOOP: NativeHookOutput = { exitCode: 0 };

/**
 * Watch-only formatter. Always fail open: `{ exitCode: 0 }` with no stdout,
 * regardless of event or action. Never throws.
 *
 * Per https://developers.openai.com/codex/hooks, these events could later
 * support deny / inject / continue (not used while watch-only):
 *
 * Deny
 * - PreToolUse: `{ hookSpecificOutput: { hookEventName, permissionDecision: "deny", permissionDecisionReason } }`
 *   (legacy `{ decision: "block", reason }` or exit 2 + stderr also work)
 * - PermissionRequest: `{ hookSpecificOutput: { decision: { behavior: "deny", message } } }`
 * - UserPromptSubmit: `{ decision: "block", reason }` or exit 2 + stderr
 * - PreCompact / PostCompact: `{ continue: false }`
 * - PostToolUse: `{ decision: "block", reason }` — replaces the tool result; does not undo side effects
 *
 * Inject (additionalContext / plain stdout)
 * - SessionStart: `hookSpecificOutput.additionalContext` or plain stdout (developer context)
 * - UserPromptSubmit: same
 * - PreToolUse / PostToolUse: `hookSpecificOutput.additionalContext`
 * - SubagentStart: `hookSpecificOutput.additionalContext`
 *
 * Answer / auto-continue
 * - Stop / SubagentStop: `{ decision: "block", reason }` continues the agent
 *   (`reason` becomes the next user prompt). Honor `stop_hook_active`.
 *
 * Observational only (output cannot steer Codex): SessionEnd, Interrupt,
 * PreModelRequest, PostModelRequest.
 *
 * Unsure: `permissionDecision: "ask"` and `decision: "approve"` are parsed
 * but not supported yet (Codex marks the hook failed and continues).
 */
export function format(_nativeEvent: string, _action: HookAction): NativeHookOutput {
  return { ...NOOP };
}
