import { describe, expect, it } from "vitest";
import { normalize, sanitizeToolInput } from "../src/daemon/normalize/cursor.js";

const FIXED = new Date("2026-01-02T03:04:05.000Z");
const now = () => FIXED;
const SID = "conv-123";
const CWD = "/Users/someone/projects/my-repo";
const TP = "/Users/someone/.cursor/projects/x/transcript.jsonl";

const base = (extra: Record<string, unknown> = {}) => ({
  conversation_id: SID,
  cwd: CWD,
  transcript_path: TP,
  workspace_roots: [CWD],
  ...extra,
});

describe("normalize: lifecycle events", () => {
  it("maps sessionStart to session_start with startup source", () => {
    const ev = normalize("sessionStart", base({ session_id: SID, composer_mode: "agent" }), now);
    expect(ev).not.toBeNull();
    expect(ev!.kind).toBe("session_start");
    expect(ev!.source).toBe("startup");
    expect(ev!.agent).toBe("cursor");
  });

  it("maps sessionEnd, beforeSubmitPrompt, preCompact, stop, afterAgentResponse", () => {
    expect(normalize("sessionEnd", base({ session_id: SID }), now)!.kind).toBe("session_end");
    expect(normalize("beforeSubmitPrompt", base({ prompt: "hi" }), now)!.kind).toBe("prompt_submit");
    expect(normalize("preCompact", base({ trigger: "auto" }), now)!.kind).toBe("pre_compact");
    expect(normalize("stop", base({ status: "completed", loop_count: 0 }), now)!.kind).toBe("stop");
    expect(normalize("afterAgentResponse", base({ text: "done" }), now)!.kind).toBe("notification");
  });

  it("maps preToolUse and postToolUse with tool name", () => {
    const pre = normalize(
      "preToolUse",
      base({ tool_name: "Shell", tool_input: { command: "ls" } }),
      now,
    );
    const post = normalize(
      "postToolUse",
      base({ tool_name: "Read", tool_input: { file_path: "/a" } }),
      now,
    );
    expect(pre!.kind).toBe("pre_tool");
    expect(pre!.tool?.name).toBe("Shell");
    expect(post!.kind).toBe("post_tool");
    expect(post!.tool?.name).toBe("Read");
  });

  it("maps beforeShellExecution to permission_request with Shell", () => {
    const ev = normalize("beforeShellExecution", base({ command: "npm test", sandbox: false }), now);
    expect(ev!.kind).toBe("permission_request");
    expect(ev!.tool?.name).toBe("Shell");
    expect(ev!.tool?.input.command).toBe("npm test");
    expect(ev!.tool?.input.sandbox).toBe(false);
  });

  it("maps afterShellExecution to post_tool with Shell", () => {
    const ev = normalize("afterShellExecution", base({ command: "npm test", output: "ok", duration: 12 }), now);
    expect(ev!.kind).toBe("post_tool");
    expect(ev!.tool?.name).toBe("Shell");
  });

  it("maps beforeMCPExecution to permission_request", () => {
    const ev = normalize(
      "beforeMCPExecution",
      base({ tool_name: "list_issues", tool_input: '{"q":"x"}', mcp_server_name: "linear" }),
      now,
    );
    expect(ev!.kind).toBe("permission_request");
    expect(ev!.tool?.name).toBe("list_issues");
    expect(ev!.tool?.input.mcp_server_name).toBe("linear");
  });

  it("maps afterMCPExecution to post_tool", () => {
    const ev = normalize(
      "afterMCPExecution",
      base({ tool_name: "list_issues", mcp_server_name: "linear", result_json: "{}" }),
      now,
    );
    expect(ev!.kind).toBe("post_tool");
    expect(ev!.tool?.name).toBe("list_issues");
  });

  it("maps beforeReadFile to permission_request with Read", () => {
    const ev = normalize("beforeReadFile", base({ file_path: "/src/a.ts", content: "secret" }), now);
    expect(ev!.kind).toBe("permission_request");
    expect(ev!.tool?.name).toBe("Read");
    expect(ev!.tool?.input.file_path).toBe("/src/a.ts");
  });

  it("maps afterFileEdit to file_edit with Write metadata", () => {
    const ev = normalize(
      "afterFileEdit",
      base({ file_path: "/src/a.ts", edits: [{ old_string: "a", new_string: "b" }] }),
      now,
    );
    expect(ev!.kind).toBe("file_edit");
    expect(ev!.tool?.name).toBe("Write");
    expect(ev!.tool?.input.file_path).toBe("/src/a.ts");
    expect(ev!.tool?.input.edits_count).toBe(1);
  });

  it("sets agent, sessionId, cwd, repo, transcriptPath", () => {
    const ev = normalize("stop", base(), now)!;
    expect(ev.agent).toBe("cursor");
    expect(ev.sessionId).toBe(SID);
    expect(ev.cwd).toBe(CWD);
    expect(ev.repo).toBe("my-repo");
    expect(ev.transcriptPath).toBe(TP);
  });

  it("uses conversation_id, falling back to session_id", () => {
    expect(normalize("stop", { session_id: "sess-only", cwd: CWD }, now)!.sessionId).toBe("sess-only");
    expect(
      normalize("stop", { conversation_id: "conv-pref", session_id: "sess-other", cwd: CWD }, now)!
        .sessionId,
    ).toBe("conv-pref");
  });

  it("falls back to workspace_roots[0] when cwd is missing", () => {
    const ev = normalize("stop", { conversation_id: SID, workspace_roots: ["/ws/app"] }, now)!;
    expect(ev.cwd).toBe("/ws/app");
    expect(ev.repo).toBe("app");
  });

  it("uses the injected now() for the timestamp", () => {
    expect(normalize("stop", base(), now)!.timestamp).toBe("2026-01-02T03:04:05.000Z");
  });

  it("uses the real clock when no now is injected", () => {
    const before = Date.now();
    const ev = normalize("stop", base())!;
    const after = Date.now();
    const t = Date.parse(ev.timestamp);
    expect(t).toBeGreaterThanOrEqual(before);
    expect(t).toBeLessThanOrEqual(after);
  });

  it("generates unique ids per event", () => {
    const a = normalize("stop", base(), now)!;
    const b = normalize("stop", base(), now)!;
    expect(a.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(b.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.id).not.toBe(b.id);
  });

  it("omits repo and transcriptPath when absent", () => {
    const ev = normalize("stop", { conversation_id: SID }, now)!;
    expect(ev.cwd).toBe("");
    expect("repo" in ev).toBe(false);
    expect("transcriptPath" in ev).toBe(false);
  });

  it("derives repo from the last path segment, tolerating a trailing slash", () => {
    expect(normalize("stop", base({ cwd: "/a/b/repo-x/" }), now)!.repo).toBe("repo-x");
  });

  it("does not set source on non-session events", () => {
    const ev = normalize("stop", base(), now)!;
    expect("source" in ev).toBe(false);
  });

  it("does not set tool or promptSummary on events that do not carry them", () => {
    const stop = normalize("stop", base({ tool_name: "Shell", prompt: "x" }), now)!;
    expect("tool" in stop).toBe(false);
    expect("promptSummary" in stop).toBe(false);
  });
});

describe("normalize: event name resolution", () => {
  it("falls back to payload.hook_event_name when nativeEvent is empty", () => {
    expect(normalize("", base({ hook_event_name: "stop" }), now)!.kind).toBe("stop");
  });

  it("prefers nativeEvent over payload.hook_event_name", () => {
    expect(normalize("stop", base({ hook_event_name: "sessionEnd" }), now)!.kind).toBe("stop");
  });

  it("returns null when neither name is available", () => {
    expect(normalize("", base(), now)).toBeNull();
  });
});

describe("normalize: null cases", () => {
  it("returns null for a non-object payload", () => {
    for (const p of [null, undefined, "string", 42, true, [], ["stop"]]) {
      expect(normalize("stop", p, now)).toBeNull();
    }
  });

  it("returns null for an unknown event", () => {
    expect(normalize("NotAnEvent", base(), now)).toBeNull();
    expect(normalize("Stop", base(), now)).toBeNull();
    expect(normalize("beforeTabFileRead", base(), now)).toBeNull();
  });

  it("returns null when session id is missing", () => {
    expect(normalize("stop", { cwd: CWD }, now)).toBeNull();
  });

  it("returns null when session id is empty or not a string", () => {
    expect(normalize("stop", base({ conversation_id: "", session_id: "" }), now)).toBeNull();
    expect(normalize("stop", base({ conversation_id: 123, session_id: 456 }), now)).toBeNull();
  });

  it("returns null for preToolUse/postToolUse without tool_name", () => {
    expect(normalize("preToolUse", base({ tool_input: {} }), now)).toBeNull();
    expect(normalize("postToolUse", base({ tool_name: "" }), now)).toBeNull();
  });
});

describe("normalize: never throws", () => {
  it("returns null for a throwing getter on the payload", () => {
    const payload = {};
    Object.defineProperty(payload, "conversation_id", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    expect(() => normalize("stop", payload, now)).not.toThrow();
    expect(normalize("stop", payload, now)).toBeNull();
  });

  it("returns null for a Proxy whose traps throw", () => {
    const payload = new Proxy(
      {},
      {
        get() {
          throw new Error("trap");
        },
      },
    );
    expect(normalize("stop", payload, now)).toBeNull();
  });

  it("returns null when the injected now() throws", () => {
    const badNow = () => {
      throw new Error("clock broke");
    };
    expect(normalize("stop", base(), badNow)).toBeNull();
  });

  it("handles circular payloads without throwing", () => {
    const payload: Record<string, unknown> = base({ tool_name: "Shell" });
    payload.self = payload;
    const toolInput: Record<string, unknown> = { command: "echo hi" };
    toolInput.loop = toolInput;
    payload.tool_input = toolInput;
    expect(() => normalize("preToolUse", payload, now)).not.toThrow();
    const ev = normalize("preToolUse", payload, now);
    expect(ev!.tool?.input.command).toBe("echo");
    expect(() => JSON.stringify(ev)).not.toThrow();
  });

  it("does not throw on odd field types", () => {
    const weird = base({
      cwd: 12,
      transcript_path: { a: 1 },
      tool_name: ["Shell"],
      tool_input: "not-an-object",
      prompt: Symbol("x"),
    });
    expect(() => normalize("beforeSubmitPrompt", weird, now)).not.toThrow();
    const ev = normalize("beforeSubmitPrompt", weird, now)!;
    expect(ev.cwd).toBe(CWD);
    expect(ev.promptSummary).toBe("prompt (0 chars)");
    expect("transcriptPath" in ev).toBe(false);
  });

  it("does not throw on garbage native event names", () => {
    for (const n of [null, 0, {}, [], Symbol("s")] as unknown[]) {
      expect(() => normalize(n as string, base(), now)).not.toThrow();
    }
  });

  it("tolerates non-object tool_input", () => {
    for (const ti of [null, "str", 5, ["a"]]) {
      const ev = normalize("preToolUse", base({ tool_name: "Shell", tool_input: ti }), now);
      expect(ev!.tool?.input).toEqual({});
    }
  });

  it("defaults MCP tool name when missing", () => {
    const ev = normalize("beforeMCPExecution", base({ mcp_server_name: "linear" }), now);
    expect(ev!.tool?.name).toBe("MCP");
  });
});

describe("PRIVACY: prompts", () => {
  it("records promptSummary as exactly 'prompt (<N> chars)'", () => {
    const prompt = "Please refactor the billing module to use Stripe v3";
    const ev = normalize("beforeSubmitPrompt", base({ prompt }), now)!;
    expect(ev.promptSummary).toBe(`prompt (${prompt.length} chars)`);
  });

  it("reports 0 chars for an empty or missing prompt", () => {
    expect(normalize("beforeSubmitPrompt", base({ prompt: "" }), now)!.promptSummary).toBe(
      "prompt (0 chars)",
    );
    expect(normalize("beforeSubmitPrompt", base(), now)!.promptSummary).toBe("prompt (0 chars)");
  });

  it("never includes the raw prompt text anywhere in the serialized event", () => {
    const secret = "SECRET-PROMPT-7f3a9c-do-not-store";
    const ev = normalize(
      "beforeSubmitPrompt",
      base({ prompt: secret, hook_event_name: "beforeSubmitPrompt", message: secret }),
      now,
    )!;
    expect(JSON.stringify(ev)).not.toContain("SECRET-PROMPT");
    expect(JSON.stringify(ev)).not.toContain(secret);
  });
});

describe("PRIVACY: file contents, edits, output, agent text", () => {
  it("never includes beforeReadFile content", () => {
    const secret = "FILE-CONTENT-SECRET-4411";
    const ev = normalize("beforeReadFile", base({ file_path: "/a.ts", content: secret }), now)!;
    expect(JSON.stringify(ev)).not.toContain(secret);
    expect(JSON.stringify(ev)).not.toContain("content");
  });

  it("never includes afterFileEdit old_string/new_string", () => {
    const marker = "CONTENT-MARKER-XYZ-901";
    const ev = normalize(
      "afterFileEdit",
      base({
        file_path: "/src/a.ts",
        edits: [{ old_string: `old ${marker}`, new_string: `new ${marker}` }],
      }),
      now,
    )!;
    const s = JSON.stringify(ev);
    expect(s).not.toContain(marker);
    expect(s).not.toContain("old_string");
    expect(s).not.toContain("new_string");
    expect(ev.tool?.input.edits_count).toBe(1);
  });

  it("never includes afterShellExecution output", () => {
    const secret = "SHELL-OUTPUT-SECRET-99";
    const ev = normalize(
      "afterShellExecution",
      base({ command: "cat .env", output: secret, duration: 3 }),
      now,
    )!;
    expect(JSON.stringify(ev)).not.toContain(secret);
    expect(JSON.stringify(ev)).not.toContain("output");
  });

  it("never includes afterMCPExecution result_json or tool_input", () => {
    const secret = "MCP-RESULT-SECRET-77";
    const ev = normalize(
      "afterMCPExecution",
      base({
        tool_name: "get_secret",
        tool_input: `{"token":"${secret}"}`,
        result_json: `{"token":"${secret}"}`,
        mcp_server_name: "vault",
      }),
      now,
    )!;
    expect(JSON.stringify(ev)).not.toContain(secret);
    expect(JSON.stringify(ev)).not.toContain("result_json");
    expect(JSON.stringify(ev)).not.toContain("tool_input");
    expect(ev.tool?.input.mcp_server_name).toBe("vault");
  });

  it("never includes afterAgentResponse text", () => {
    const secret = "AGENT-TEXT-SECRET-55";
    const ev = normalize("afterAgentResponse", base({ text: secret }), now)!;
    expect(JSON.stringify(ev)).not.toContain(secret);
    expect("text" in ev).toBe(false);
  });

  it("never includes postToolUse tool_output", () => {
    const secret = "TOOL-OUTPUT-SECRET-22";
    const ev = normalize(
      "postToolUse",
      base({
        tool_name: "Shell",
        tool_input: { command: "ls" },
        tool_output: secret,
      }),
      now,
    )!;
    expect(JSON.stringify(ev)).not.toContain(secret);
    expect(JSON.stringify(ev)).not.toContain("tool_output");
  });

  it("drops Write content and records only lengths", () => {
    const marker = "WRITE-BODY-SECRET";
    const ev = normalize(
      "preToolUse",
      base({ tool_name: "Write", tool_input: { file_path: "/a.ts", content: marker } }),
      now,
    )!;
    expect(JSON.stringify(ev)).not.toContain(marker);
    expect(ev.tool?.input).toEqual({ file_path: "/a.ts", content_len: marker.length });
  });
});

describe("PRIVACY: Shell command", () => {
  it("redacts then truncates command to 200 chars and sets command_truncated true", () => {
    const long = "cat " + Array.from({ length: 8 }, () => "d/" + "m".repeat(25)).join(" ");
    const out = sanitizeToolInput("Shell", { command: long });
    expect(out.command).toHaveLength(200);
    expect(out.command_truncated).toBe(true);
  });

  it("sets command_truncated false for a command at or under 200 chars", () => {
    const exact = "cat d/" + "m".repeat(25);
    const short = "ls -la";
    expect(sanitizeToolInput("Shell", { command: exact })).toEqual({
      command: exact,
      command_truncated: false,
    });
    expect(sanitizeToolInput("Shell", { command: short })).toEqual({
      command: short,
      command_truncated: false,
    });
  });

  it("applies truncation on beforeShellExecution", () => {
    const long = "cat " + Array.from({ length: 8 }, () => "d/" + "m".repeat(25)).join(" ");
    const ev = normalize("beforeShellExecution", base({ command: long }), now)!;
    expect(ev.tool?.input.command).toHaveLength(200);
    expect(ev.tool?.input.command_truncated).toBe(true);
    expect(JSON.stringify(ev)).not.toContain("x".repeat(201));
  });

  it("does not apply command truncation to non-Shell tools", () => {
    const out = sanitizeToolInput("Read", { command: "x".repeat(300) });
    expect("command" in out).toBe(false);
  });
});

describe("PRIVACY: allowlist and string caps", () => {
  it("drops non-allowlisted keys", () => {
    const out = sanitizeToolInput("Read", {
      file_path: "/a",
      secret_token: "TOKEN-ABC",
      other: 1,
      nested: { a: 1 },
    });
    expect(out).toEqual({ file_path: "/a" });
  });

  it("keeps allowlisted number and boolean scalars", () => {
    const out = sanitizeToolInput("Shell", { timeout: 5000, sandbox: true, replace_all: false });
    expect(out).toEqual({ timeout: 5000, sandbox: true, replace_all: false });
  });

  it("caps allowlisted string values at 500 chars", () => {
    const out = sanitizeToolInput("Read", { file_path: "p".repeat(900), description: "d".repeat(600) });
    expect(out.file_path).toBe("p".repeat(500));
    expect(out.description).toBeUndefined(); // descriptions over 100 chars are dropped
  });

  it("returns an empty object for non-object tool_input", () => {
    expect(sanitizeToolInput("Read", null)).toEqual({});
    expect(sanitizeToolInput("Read", "file_path")).toEqual({});
    expect(sanitizeToolInput("Read", ["file_path"])).toEqual({});
  });
});
