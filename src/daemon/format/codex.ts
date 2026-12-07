import type { HookAction, NativeHookOutput } from "../../shared/schema.js";

const NOOP: NativeHookOutput = { exitCode: 0 };

/**
 * One thing is ever said to Codex: "allow", on a PermissionRequest of a kind you turned on.
 * Everything else fails open: `{ exitCode: 0 }` with no stdout. Never throws.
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
export function format(nativeEvent: string, action: HookAction): NativeHookOutput {
  try {
    if (nativeEvent === "PermissionRequest" && action?.action === "answer" && action.answer === "allow" && action.decisionId === "auto") {
      return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } }), exitCode: 0 };
    }
  } catch {
    /* fail open */
  }
  return { ...NOOP };
}
