/**
 * A fake Claude Code that fires the real hook payload shapes (test/fixtures/claude_code_live) through the
 * daemon's own request path, and keeps what came back at each step. Used by the e2e test.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { handleEvent, type HandleDeps } from "../../src/daemon/server.js";
import type { Store } from "../../src/daemon/store.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "claude_code_live");
const fixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8")) as Record<string, unknown>;

export interface Step {
  event: string;
  what: string;
  /** What the hook printed back, or "" for silence. */
  said: string;
  ms: number;
}

export interface Tool {
  name: "Read" | "Edit" | "Write" | "Bash" | "Grep" | "mcp__personify__judge";
  input: Record<string, unknown>;
}

export function fakeAgent(store: Store, deps: HandleDeps, sessionId: string, cwd: string) {
  const steps: Step[] = [];
  async function fire(event: string, file: string, over: Record<string, unknown> = {}, what = ""): Promise<string> {
    const payload = { ...fixture(file), session_id: sessionId, cwd, transcript_path: join(cwd, "t.jsonl"), hook_event_name: event, ...over };
    const t0 = performance.now();
    const out = await handleEvent({ agent: "claude_code", nativeEvent: event, payload }, store, deps);
    steps.push({ event, what, said: out.stdout ?? "", ms: performance.now() - t0 });
    return out.stdout ?? "";
  }
  return {
    steps,
    start: () => fire("SessionStart", "SessionStart", { source: "startup" }),
    prompt: (text: string) => fire("UserPromptSubmit", "UserPromptSubmit", { prompt: text }, "(a prompt)"),
    async tool(t: Tool): Promise<{ pre: string; post: string }> {
      const what = String(t.input.command ?? t.input.file_path ?? t.input.situation ?? t.name);
      const file = t.name === "Bash" ? "PreToolUse.Bash" : "PreToolUse.Write";
      const pre = await fire("PreToolUse", file, { tool_name: t.name, tool_input: t.input }, `${t.name} ${what}`);
      const post = await fire("PostToolUse", "PostToolUse", { tool_name: t.name, tool_input: t.input, tool_response: { stdout: "", interrupted: false } }, `${t.name} ${what}`);
      return { pre, post };
    },
    compact: () => fire("PreCompact", "SessionStart", { trigger: "auto" }),
    stop: (message: string, active = false) => fire("Stop", "Stop", { last_assistant_message: message, stop_hook_active: active }),
    end: () => fire("SessionEnd", "SessionEnd"),
  };
}

/** About 30 tool calls of ordinary work, with one risky install and one `judge` call in the middle. */
export function workday(cwd: string): Tool[] {
  const read = (f: string): Tool => ({ name: "Read", input: { file_path: join(cwd, f) } });
  const edit = (f: string): Tool => ({ name: "Edit", input: { file_path: join(cwd, f), old_string: "a", new_string: "b".repeat(200) } });
  const write = (f: string, content = "export const x = 1;\n"): Tool => ({ name: "Write", input: { file_path: join(cwd, f), content } });
  const bash = (command: string): Tool => ({ name: "Bash", input: { command } });
  return [
    read("README.md"),
    read("src/app.ts"),
    { name: "Grep", input: { pattern: "export", path: join(cwd, "src") } },
    bash("git status"),
    bash("ls src"),
    edit("src/app.ts"),
    read("src/util.ts"),
    edit("src/util.ts"),
    bash("npm test"),
    read("src/api.ts"),
    edit("src/api.ts"),
    write("src/helpers/format.ts", "// TODO: handle errors\nexport const f = 1;\n".repeat(20)),
    { name: "mcp__personify__judge", input: { kind: "naming", situation: "rename util.ts to utilities.ts" } },
    bash("mv src/util.ts src/utilities.ts"),
    edit("src/app.ts"),
    bash("npm install left-pad"),
    read("package.json"),
    edit("package.json"),
    write("src/helpers/parse.ts"),
    edit("src/api.ts"),
    read("src/app.ts"),
    edit("src/server.ts"),
    bash("git diff --stat"),
    write("src/helpers/validate.ts"),
    edit("src/router.ts"),
    read("src/router.ts"),
    edit("src/config.ts"),
    bash("grep -rn utilities src"),
    edit("src/app.ts"),
    edit("src/util.test.ts"),
  ];
}
