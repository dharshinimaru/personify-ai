import { describe, expect, it } from "vitest";
import { normalizeClaudeCode as claude } from "../../src/daemon/normalize/claudeCode.js";
import { normalize as cursor } from "../../src/daemon/normalize/cursor.js";
import { normalize as codex } from "../../src/daemon/normalize/codex.js";
import { redactCommand } from "../../src/daemon/normalize/redactCommand.js";

const SECRET = "hunter2-SECRETVALUE-9981";
const CMD = `curl -H "Authorization: Bearer ${SECRET}" https://example.com/x?token=${SECRET} && echo ${SECRET}`;
const base = { session_id: "s1", cwd: "/tmp/repo", transcript_path: "/tmp/t.jsonl" };

describe("PRIVACY: no agent stores raw command text", () => {
  const cases: [string, () => unknown][] = [
    ["claude_code", () => claude("PreToolUse", { ...base, tool_name: "Bash", tool_input: { command: CMD } })],
    ["cursor shell", () => cursor("preToolUse", { conversation_id: "c1", workspace_roots: ["/tmp/repo"], tool_name: "Shell", tool_input: { command: CMD } })],
    ["cursor beforeShell", () => cursor("beforeShellExecution", { conversation_id: "c1", workspace_roots: ["/tmp/repo"], command: CMD })],
    ["codex bash", () => codex("PreToolUse", { ...base, tool_name: "Bash", tool_input: { command: CMD } })],
    ["codex apply_patch", () => codex("PreToolUse", { ...base, tool_name: "apply_patch", tool_input: { command: CMD } })],
  ];
  for (const [name, run] of cases) {
    it(`${name}: stored record holds only the redacted form`, () => {
      const json = JSON.stringify(run());
      expect(json).not.toContain(SECRET);
      expect(json).not.toContain(CMD);
    });
  }
  it("redacted form is what redactCommand returns", () => {
    const ev = codex("PreToolUse", { ...base, tool_name: "Bash", tool_input: { command: CMD } })!;
    expect(ev.tool?.input.command).toBe(redactCommand(CMD).command);
  });
});
