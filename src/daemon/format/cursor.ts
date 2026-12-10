import type { HookAction, NativeHookOutput } from "../../shared/schema.js";
import { waiting } from "./waiting.js";

const NOOP: NativeHookOutput = { exitCode: 0 };

function json(obj: unknown): NativeHookOutput {
  return { stdout: JSON.stringify(obj), exitCode: 0 };
}

function nonEmpty(s: unknown): s is string {
  return typeof s === "string" && s.length > 0;
}

/**
 * Cursor native output field names are snake_case per
 * https://cursor.com/docs/hooks (user_message, agent_message, additional_context,
 * followup_message, continue). CamelCase variants are not documented.
 *
 * Shapes used:
 * - preToolUse / beforeShellExecution / beforeMCPExecution:
 *     { permission: "allow"|"deny"|"ask", user_message?, agent_message? }
 *     (preToolUse also allows updated_input; ask is not enforced)
 * - beforeReadFile: { permission: "allow"|"deny", user_message? }  — no agent_message
 * - beforeSubmitPrompt: { continue: boolean, user_message? }
 * - sessionStart: { additional_context?, env? }
 * - postToolUse: { additional_context?, updated_mcp_tool_output? }
 * - stop: { followup_message? }
 * - preCompact: { user_message? }  — UI only; cannot inject agent context
 *
 * Unsure / no documented output fields (always fail-open, no stdout):
 * sessionEnd, afterShellExecution, afterMCPExecution, afterFileEdit,
 * afterAgentResponse.
 */
function permissionBody(
  nativeEvent: string,
  permission: "allow" | "deny",
  message: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = { permission };
  body.user_message = message;
  // beforeReadFile documents user_message only.
  if (nativeEvent !== "beforeReadFile") body.agent_message = message;
  return body;
}

/**
 * Format a HookAction as Cursor native hook output.
 * Fails open: never throws; anything unexpected yields { exitCode: 0 } with no output.
 */
export function format(nativeEvent: string, action: HookAction): NativeHookOutput {
  try {
    if (!action || action.action === "allow") return { exitCode: 0 };

    switch (nativeEvent) {
      case "preToolUse":
      case "beforeShellExecution":
      case "beforeMCPExecution":
      case "beforeReadFile": {
        // A permission prompt Personify answers for you (only for a kind you turned on).
        if (action.action === "answer" && action.answer === "allow" && action.decisionId === "auto" && (nativeEvent === "beforeShellExecution" || nativeEvent === "beforeMCPExecution")) {
          return json({ permission: "allow" });
        }
        if (action.action === "deny" && nonEmpty(action.reason)) {
          return json(permissionBody(nativeEvent, "deny", action.reason));
        }
        if (action.action === "answer" && nonEmpty(action.answer) && nativeEvent === "preToolUse") {
          // Deny the tool (e.g. AskUserQuestion) and feed the predicted answer back.
          return json(permissionBody(nativeEvent, "deny", action.answer));
        }
        // Escalate HOLDS the call: deny, telling the agent to wait for the user.
        if (
          action.action === "escalate" &&
          nonEmpty(action.question) &&
          (nativeEvent === "preToolUse" || nativeEvent === "beforeShellExecution")
        ) {
          return json(permissionBody(nativeEvent, "deny", waiting(action.question)));
        }
        return { exitCode: 0 };
      }

      case "beforeSubmitPrompt":
        if (action.action === "deny" && nonEmpty(action.reason)) {
          return json({ continue: false, user_message: action.reason });
        }
        return { exitCode: 0 };

      case "sessionStart":
        if (action.action === "inject" && nonEmpty(action.context)) {
          return json({ additional_context: action.context });
        }
        return { exitCode: 0 };

      case "postToolUse":
        if (action.action === "inject" && nonEmpty(action.context)) {
          return json({ additional_context: action.context });
        }
        return { exitCode: 0 };

      case "stop":
        // Cursor has no Stop-block equivalent. followup_message is auto-submitted
        // as the next user message (loop-limited by hooks.json loop_limit).
        if (action.action === "answer" && nonEmpty(action.answer)) {
          return json({ followup_message: action.answer });
        }
        // Done-check deny: send the reason back as the follow-up so the agent keeps working.
        if (action.action === "deny" && nonEmpty(action.reason)) {
          return json({ followup_message: action.reason });
        }
        return { exitCode: 0 };

      // sessionEnd, afterShellExecution, afterMCPExecution, afterFileEdit,
      // afterAgentResponse, preCompact, and unknown events: no agent-facing output.
      default:
        return { exitCode: 0 };
    }
  } catch {
    return { ...NOOP };
  }
}
