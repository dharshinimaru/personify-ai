import type { HookAction, NativeHookOutput } from "../../shared/schema.js";
import { waiting } from "./waiting.js";

const NOOP: NativeHookOutput = { exitCode: 0 };

/**
 * Said to Codex: "allow" on a PermissionRequest of a kind you turned on; and (v3) a steer as context
 * (SessionStart, UserPromptSubmit, PreToolUse, PostToolUse), a hold as a PreToolUse deny, and a pre-review
 * as a Stop block. Everything else fails open: `{ exitCode: 0 }` with no stdout. Never throws.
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
    // Steers, holds and pre-review from the v3 consult only (documented hook outputs; not yet verified live
    // against a running Codex). Everything else Personify decides stays unsaid to Codex.
    if (!action || !("v3" in action) || action.v3 !== true) return NOOP;
    if (action && (nativeEvent === "SessionStart" || nativeEvent === "UserPromptSubmit") && action.action === "inject" && action.context) {
      return { stdout: action.context, exitCode: 0 };
    }
    if (action && (nativeEvent === "PreToolUse" || nativeEvent === "PostToolUse") && action.action === "inject" && action.context) {
      return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: nativeEvent, additionalContext: action.context } }), exitCode: 0 };
    }
    if (action && nativeEvent === "PreToolUse" && (action.action === "escalate" || action.action === "deny")) {
      const reason = action.action === "escalate" ? waiting(action.question) : action.reason;
      if (reason) return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }), exitCode: 0 };
    }
    if (action && nativeEvent === "Stop" && action.action === "deny" && action.reason) {
      return { stdout: JSON.stringify({ decision: "block", reason: action.reason }), exitCode: 0 };
    }
  } catch {
    /* fail open */
  }
  return { ...NOOP };
}
