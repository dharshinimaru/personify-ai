/**
 * Adds a line only you see (`systemMessage`) to whatever a hook already answers, for the agents that
 * show one: Claude Code and Codex, at session start and when the agent finishes.
 */
import type { NativeHookOutput } from "../../shared/schema.js";

export function withUserLine(nativeEvent: string, out: NativeHookOutput, line: string | undefined): NativeHookOutput {
  if (!line || (nativeEvent !== "SessionStart" && nativeEvent !== "Stop")) return out;
  try {
    let body: Record<string, unknown> = {};
    if (out.stdout) {
      if (out.stdout.trimStart().startsWith("{")) body = JSON.parse(out.stdout) as Record<string, unknown>;
      // Plain text at session start is context for the agent: it keeps going there.
      else if (nativeEvent === "SessionStart") body = { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: out.stdout } };
      else return out;
    }
    const said = typeof body.systemMessage === "string" ? `${body.systemMessage}\n${line}` : line;
    return { ...out, stdout: JSON.stringify({ ...body, systemMessage: said }) };
  } catch {
    return out;
  }
}
