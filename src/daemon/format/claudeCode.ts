import type { HookAction, NativeHookOutput } from "../../shared/schema.js";

const NOOP: NativeHookOutput = { exitCode: 0 };

function json(obj: unknown): NativeHookOutput {
  return { stdout: JSON.stringify(obj), exitCode: 0 };
}

function nonEmpty(s: unknown): s is string {
  return typeof s === "string" && s.length > 0;
}

/**
 * Format a HookAction as Claude Code native hook output.
 * Fails open: never throws; anything unexpected yields { exitCode: 0 } with no output.
 */
export function formatClaudeCode(
  nativeEvent: string,
  action: HookAction,
  opts?: { stopHookActive?: boolean },
): NativeHookOutput {
  try {
    if (!action || action.action === "allow") return { exitCode: 0 };

    // Shown to the user in their terminal; never enters the agent's context.
    if (action.action === "inform") return nonEmpty(action.message) ? json({ systemMessage: action.message }) : { exitCode: 0 };

    switch (nativeEvent) {
      case "Stop":
        // Loop guard: never block again when already continuing from a Stop hook.
        if (opts?.stopHookActive) return { exitCode: 0 };
        if (action.action === "answer" && nonEmpty(action.answer)) {
          return json({ decision: "block", reason: action.answer });
        }
        // Done-check: the engine denies a premature stop; the reason tells the agent what is missing.
        if (action.action === "deny" && nonEmpty(action.reason)) {
          return json({ decision: "block", reason: action.reason });
        }
        return { exitCode: 0 };

      case "PreToolUse": {
        if (action.action === "deny" && nonEmpty(action.reason)) {
          return json({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: action.reason,
            },
          });
        }
        if (action.action === "answer" && nonEmpty(action.answer)) {
          return json({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: action.answer,
            },
          });
        }
        if (action.action === "inject" && nonEmpty(action.context)) {
          return json({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              additionalContext: action.context,
            },
          });
        }
        // Escalate HOLDS the call: Claude Code asks the user instead of running the tool.
        if (action.action === "escalate" && nonEmpty(action.question)) {
          return json({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "ask",
              permissionDecisionReason: action.question,
            },
          });
        }
        return { exitCode: 0 };
      }

      case "PermissionRequest":
        // escalate -> no output: the normal permission dialog is the hold.
        // answer "allow" -> the daemon approved it for the user (an auto type; see daemon/autoAnswer.ts).
        if (action.action === "answer" && action.answer === "allow") {
          return json({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
        }
        if (action.action === "deny" && nonEmpty(action.reason)) {
          return json({
            hookSpecificOutput: {
              hookEventName: "PermissionRequest",
              decision: { behavior: "deny", message: action.reason },
            },
          });
        }
        return { exitCode: 0 };

      case "SessionStart":
      case "UserPromptSubmit":
        if (action.action === "inject" && nonEmpty(action.context)) {
          return { stdout: action.context, exitCode: 0 };
        }
        return { exitCode: 0 };

      case "PostToolUse":
        // A steer or re-anchor for the next step. (PostToolUse can't undo anything, so only inject.)
        if (action.action === "inject" && action.v3 && nonEmpty(action.context)) {
          return json({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: action.context } });
        }
        return { exitCode: 0 };

      // PreCompact (snapshot stored by daemon), SessionEnd,
      // Notification, and unknown events: no output.
      default:
        return { exitCode: 0 };
    }
  } catch {
    return { ...NOOP };
  }
}
