import { describe, expect, it } from "vitest";
import { normalizeClaudeCode, sanitizeToolInput } from "../src/daemon/normalize/claudeCode.js";

const FIXED = new Date("2026-01-02T03:04:05.000Z");
const now = () => FIXED;
const SID = "sess-123";
const CWD = "/Users/someone/projects/my-repo";
const TP = "/Users/someone/.claude/projects/x/transcript.jsonl";

const base = (extra: Record<string, unknown> = {}) => ({
  session_id: SID,
  cwd: CWD,
  transcript_path: TP,
  ...extra,
});

describe("normalizeClaudeCode: lifecycle events", () => {
  it("maps SessionStart with each valid source", () => {
    for (const source of ["startup", "resume", "clear", "compact"] as const) {
      const ev = normalizeClaudeCode("SessionStart", base({ source }), now);
      expect(ev).not.toBeNull();
      expect(ev!.kind).toBe("session_start");
      expect(ev!.source).toBe(source);
    }
  });

  it("defaults an invalid SessionStart source to startup", () => {
    expect(normalizeClaudeCode("SessionStart", base({ source: "bogus" }), now)!.source).toBe("startup");
    expect(normalizeClaudeCode("SessionStart", base({ source: 42 }), now)!.source).toBe("startup");
    expect(normalizeClaudeCode("SessionStart", base({ source: "COMPACT" }), now)!.source).toBe("startup");
    expect(normalizeClaudeCode("SessionStart", base(), now)!.source).toBe("startup");
  });

  it("maps UserPromptSubmit to prompt_submit", () => {
    const ev = normalizeClaudeCode("UserPromptSubmit", base({ prompt: "hi" }), now);
    expect(ev!.kind).toBe("prompt_submit");
  });

  it("maps PreToolUse, PostToolUse and PermissionRequest with tool name", () => {
    const pre = normalizeClaudeCode("PreToolUse", base({ tool_name: "Bash", tool_input: { command: "ls" } }), now);
    const post = normalizeClaudeCode("PostToolUse", base({ tool_name: "Read", tool_input: { file_path: "/a" } }), now);
    const perm = normalizeClaudeCode("PermissionRequest", base({ tool_name: "Edit", tool_input: {} }), now);
    expect(pre!.kind).toBe("pre_tool");
    expect(pre!.tool?.name).toBe("Bash");
    expect(post!.kind).toBe("post_tool");
    expect(post!.tool?.name).toBe("Read");
    expect(perm!.kind).toBe("permission_request");
    expect(perm!.tool?.name).toBe("Edit");
  });

  it("maps PreCompact, Stop, SessionEnd and Notification", () => {
    expect(normalizeClaudeCode("PreCompact", base(), now)!.kind).toBe("pre_compact");
    expect(normalizeClaudeCode("Stop", base(), now)!.kind).toBe("stop");
    expect(normalizeClaudeCode("SessionEnd", base(), now)!.kind).toBe("session_end");
    expect(normalizeClaudeCode("Notification", base(), now)!.kind).toBe("notification");
  });

  it("sets agent, sessionId, cwd, repo, transcriptPath on every event", () => {
    const ev = normalizeClaudeCode("Stop", base(), now)!;
    expect(ev.agent).toBe("claude_code");
    expect(ev.sessionId).toBe(SID);
    expect(ev.cwd).toBe(CWD);
    expect(ev.repo).toBe("my-repo");
    expect(ev.transcriptPath).toBe(TP);
  });

  it("uses the injected now() for the timestamp", () => {
    const ev = normalizeClaudeCode("Stop", base(), now)!;
    expect(ev.timestamp).toBe("2026-01-02T03:04:05.000Z");
  });

  it("uses the real clock when no now is injected", () => {
    const before = Date.now();
    const ev = normalizeClaudeCode("Stop", base())!;
    const after = Date.now();
    const t = Date.parse(ev.timestamp);
    expect(t).toBeGreaterThanOrEqual(before);
    expect(t).toBeLessThanOrEqual(after);
  });

  it("generates unique ids per event", () => {
    const a = normalizeClaudeCode("Stop", base(), now)!;
    const b = normalizeClaudeCode("Stop", base(), now)!;
    expect(a.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(b.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.id).not.toBe(b.id);
  });

  it("omits repo and transcriptPath when absent", () => {
    const ev = normalizeClaudeCode("Stop", { session_id: SID }, now)!;
    expect(ev.cwd).toBe("");
    expect("repo" in ev).toBe(false);
    expect("transcriptPath" in ev).toBe(false);
  });

  it("derives repo from the last path segment, tolerating a trailing slash", () => {
    expect(normalizeClaudeCode("Stop", base({ cwd: "/a/b/repo-x/" }), now)!.repo).toBe("repo-x");
  });

  it("does not set source on non-session events", () => {
    const ev = normalizeClaudeCode("Stop", base({ source: "resume" }), now)!;
    expect("source" in ev).toBe(false);
  });

  it("does not set tool or promptSummary on events that do not carry them", () => {
    const stop = normalizeClaudeCode("Stop", base({ tool_name: "Bash", prompt: "x" }), now)!;
    expect("tool" in stop).toBe(false);
    expect("promptSummary" in stop).toBe(false);
  });
});

describe("normalizeClaudeCode: event name resolution", () => {
  it("falls back to payload.hook_event_name when nativeEvent is empty", () => {
    const ev = normalizeClaudeCode("", base({ hook_event_name: "Stop" }), now);
    expect(ev!.kind).toBe("stop");
  });

  it("falls back to payload.hook_event_name when nativeEvent is not a string", () => {
    const ev = normalizeClaudeCode(undefined as unknown as string, base({ hook_event_name: "Stop" }), now);
    expect(ev!.kind).toBe("stop");
  });

  it("prefers nativeEvent over payload.hook_event_name", () => {
    const ev = normalizeClaudeCode("Stop", base({ hook_event_name: "SessionEnd" }), now);
    expect(ev!.kind).toBe("stop");
  });

  it("returns null when neither name is available", () => {
    expect(normalizeClaudeCode("", base(), now)).toBeNull();
  });
});

describe("normalizeClaudeCode: null cases", () => {
  it("returns null for a non-object payload", () => {
    for (const p of [null, undefined, "string", 42, true, [], ["Stop"]]) {
      expect(normalizeClaudeCode("Stop", p, now)).toBeNull();
    }
  });

  it("returns null for an unknown event", () => {
    expect(normalizeClaudeCode("NotAnEvent", base(), now)).toBeNull();
    expect(normalizeClaudeCode("stop", base(), now)).toBeNull();
  });

  it("returns null when session_id is missing", () => {
    expect(normalizeClaudeCode("Stop", { cwd: CWD }, now)).toBeNull();
  });

  it("returns null when session_id is empty or not a string", () => {
    expect(normalizeClaudeCode("Stop", base({ session_id: "" }), now)).toBeNull();
    expect(normalizeClaudeCode("Stop", base({ session_id: 123 }), now)).toBeNull();
  });

  it("returns null for a tool event without tool_name", () => {
    expect(normalizeClaudeCode("PreToolUse", base({ tool_input: {} }), now)).toBeNull();
    expect(normalizeClaudeCode("PostToolUse", base({ tool_name: "" }), now)).toBeNull();
    expect(normalizeClaudeCode("PermissionRequest", base({ tool_name: 7 }), now)).toBeNull();
  });
});

describe("normalizeClaudeCode: never throws", () => {
  it("returns null for a throwing getter on the payload", () => {
    const payload = {};
    Object.defineProperty(payload, "session_id", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    expect(() => normalizeClaudeCode("Stop", payload, now)).not.toThrow();
    expect(normalizeClaudeCode("Stop", payload, now)).toBeNull();
  });

  it("returns null for a Proxy whose traps throw", () => {
    const payload = new Proxy({}, {
      get() {
        throw new Error("trap");
      },
    });
    expect(normalizeClaudeCode("Stop", payload, now)).toBeNull();
  });

  it("returns null when the injected now() throws", () => {
    const badNow = () => {
      throw new Error("clock broke");
    };
    expect(normalizeClaudeCode("Stop", base(), badNow)).toBeNull();
  });

  it("handles circular payloads without throwing", () => {
    const payload: Record<string, unknown> = base({ tool_name: "Bash" });
    payload.self = payload;
    const toolInput: Record<string, unknown> = { command: "echo hi" };
    toolInput.loop = toolInput;
    payload.tool_input = toolInput;
    expect(() => normalizeClaudeCode("PreToolUse", payload, now)).not.toThrow();
    const ev = normalizeClaudeCode("PreToolUse", payload, now);
    expect(ev!.tool?.input.command).toBe("echo");
    expect(() => JSON.stringify(ev)).not.toThrow();
  });

  it("does not throw on odd field types", () => {
    const weird = base({
      cwd: 12,
      transcript_path: { a: 1 },
      tool_name: ["Bash"],
      tool_input: "not-an-object",
      source: null,
      prompt: Symbol("x"),
    });
    expect(() => normalizeClaudeCode("UserPromptSubmit", weird, now)).not.toThrow();
    const ev = normalizeClaudeCode("UserPromptSubmit", weird, now)!;
    expect(ev.cwd).toBe("");
    expect(ev.promptSummary).toBe("prompt (0 chars)");
    expect("transcriptPath" in ev).toBe(false);
  });

  it("does not throw on garbage native event names", () => {
    for (const n of [null, 0, {}, [], Symbol("s")] as unknown[]) {
      expect(() => normalizeClaudeCode(n as string, base(), now)).not.toThrow();
    }
  });

  it("tolerates non-object tool_input", () => {
    for (const ti of [null, "str", 5, ["a"]]) {
      const ev = normalizeClaudeCode("PreToolUse", base({ tool_name: "Bash", tool_input: ti }), now);
      expect(ev!.tool?.input).toEqual({});
    }
  });
});

describe("PRIVACY: prompts", () => {
  it("records promptSummary as exactly 'prompt (<N> chars)'", () => {
    const prompt = "Please refactor the billing module to use Stripe v3";
    const ev = normalizeClaudeCode("UserPromptSubmit", base({ prompt }), now)!;
    expect(ev.promptSummary).toBe(`prompt (${prompt.length} chars)`);
  });

  it("reports 0 chars for an empty or missing prompt", () => {
    expect(normalizeClaudeCode("UserPromptSubmit", base({ prompt: "" }), now)!.promptSummary).toBe("prompt (0 chars)");
    expect(normalizeClaudeCode("UserPromptSubmit", base(), now)!.promptSummary).toBe("prompt (0 chars)");
  });

  it("never includes the raw prompt text anywhere in the serialized event", () => {
    const secret = "SECRET-PROMPT-7f3a9c-do-not-store";
    const ev = normalizeClaudeCode(
      "UserPromptSubmit",
      base({ prompt: secret, hook_event_name: "UserPromptSubmit", message: secret }),
      now,
    )!;
    expect(JSON.stringify(ev)).not.toContain("SECRET-PROMPT");
    expect(JSON.stringify(ev)).not.toContain(secret);
  });
});

describe("PRIVACY: tool responses and content", () => {
  it("never includes tool_response", () => {
    const secret = "TOOL-RESPONSE-SECRET-4411";
    const ev = normalizeClaudeCode(
      "PostToolUse",
      base({
        tool_name: "Bash",
        tool_input: { command: "cat .env" },
        tool_response: { stdout: secret, stderr: secret },
      }),
      now,
    )!;
    expect(JSON.stringify(ev)).not.toContain(secret);
    expect(JSON.stringify(ev)).not.toContain("tool_response");
  });

  it("drops Edit/Write/MultiEdit/NotebookEdit content and records only lengths", () => {
    const marker = "CONTENT-MARKER-XYZ-901";
    const cases: Array<[string, Record<string, unknown>]> = [
      ["Edit", { file_path: "/a.ts", old_string: `old ${marker}`, new_string: `new ${marker}` }],
      ["Write", { file_path: "/a.ts", content: `body ${marker}` }],
      ["MultiEdit", { file_path: "/a.ts", edits: [{ old_string: marker, new_string: marker }] }],
      ["NotebookEdit", { notebook_path: "/n.ipynb", new_source: `src ${marker}` }],
    ];
    for (const [tool, input] of cases) {
      const ev = normalizeClaudeCode("PreToolUse", base({ tool_name: tool, tool_input: input }), now)!;
      const s = JSON.stringify(ev);
      expect(s, tool).not.toContain(marker);
      expect(s, tool).not.toContain('"old_string"');
      expect(s, tool).not.toContain('"new_string"');
      expect(s, tool).not.toContain('"new_source"');
      expect(s, tool).not.toContain('"content"');
      expect(s, tool).not.toContain('"edits"');
    }
  });

  it("records *_len for content-bearing keys", () => {
    const edit = sanitizeToolInput("Edit", { old_string: "abcd", new_string: "abcdefgh" });
    expect(edit).toEqual({ old_string_len: 4, new_string_len: 8 });

    const write = sanitizeToolInput("Write", { file_path: "/x", content: "hello" });
    expect(write).toEqual({ file_path: "/x", content_len: 5 });

    const nb = sanitizeToolInput("NotebookEdit", { new_source: "x = 1" });
    expect(nb).toEqual({ new_source_len: 5 });

    const multi = sanitizeToolInput("MultiEdit", {
      file_path: "/m",
      edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "d" }],
    });
    expect(multi.edits_count).toBe(2);
    expect("edits" in multi).toBe(false);
  });

  it("does not record content lengths for non-edit tools", () => {
    const out = sanitizeToolInput("Read", { file_path: "/x", content: "secret" });
    expect(out).toEqual({ file_path: "/x" });
  });

  it("keeps Edit file_path but never leaks content through the event", () => {
    const ev = normalizeClaudeCode(
      "PreToolUse",
      base({ tool_name: "Edit", tool_input: { file_path: "/src/a.ts", old_string: "A", new_string: "B" } }),
      now,
    )!;
    expect(ev.tool?.input).toEqual({ file_path: "/src/a.ts", old_string_len: 1, new_string_len: 1 });
  });
});

describe("PRIVACY: Bash command", () => {
  it("redacts then truncates command to 200 chars and sets command_truncated true", () => {
    const long = "cat " + Array.from({ length: 8 }, () => "d/" + "m".repeat(25)).join(" ");
    const out = sanitizeToolInput("Bash", { command: long });
    expect(out.command).toHaveLength(200);
    expect(out.command_truncated).toBe(true);
  });

  it("sets command_truncated false for a command at or under 200 chars", () => {
    const exact = "cat d/" + "m".repeat(25);
    const short = "ls -la";
    expect(sanitizeToolInput("Bash", { command: exact })).toEqual({ command: exact, command_truncated: false });
    expect(sanitizeToolInput("Bash", { command: short })).toEqual({ command: short, command_truncated: false });
  });

  it("applies truncation through the normalized event", () => {
    const long = "cat " + Array.from({ length: 8 }, () => "d/" + "m".repeat(25)).join(" ");
    const ev = normalizeClaudeCode("PreToolUse", base({ tool_name: "Bash", tool_input: { command: long } }), now)!;
    expect(ev.tool?.input.command).toHaveLength(200);
    expect(ev.tool?.input.command_truncated).toBe(true);
    expect(JSON.stringify(ev)).not.toContain("x".repeat(201));
  });

  it("does not set command fields when command is missing or not a string", () => {
    expect(sanitizeToolInput("Bash", {})).toEqual({});
    const out = sanitizeToolInput("Bash", { command: 5 });
    expect("command" in out).toBe(false);
    expect("command_truncated" in out).toBe(false);
  });

  it("does not apply command truncation to non-Bash tools", () => {
    const out = sanitizeToolInput("Read", { command: "x".repeat(300) });
    expect("command" in out).toBe(false);
  });
});

describe("PRIVACY: AskUserQuestion", () => {
  it("keeps question, header, multiSelect and options", () => {
    const out = sanitizeToolInput("AskUserQuestion", {
      questions: [
        {
          question: "Which library?",
          header: "Library",
          multiSelect: false,
          options: [
            { label: "zod", description: "schema validation" },
            { label: "yup" },
          ],
        },
      ],
    });
    expect(out.questions).toEqual([
      {
        question: "Which library?",
        header: "Library",
        multiSelect: false,
        options: [
          { label: "zod", description: "schema validation" },
          { label: "yup" },
        ],
      },
    ]);
  });

  it("drops unknown fields on questions and options", () => {
    const out = sanitizeToolInput("AskUserQuestion", {
      questions: [
        {
          question: "Q?",
          secretField: "LEAK-1",
          options: [{ label: "A", description: "d", extra: "LEAK-2" }],
        },
      ],
      extraTop: "LEAK-3",
    });
    const s = JSON.stringify(out);
    expect(s).not.toContain("LEAK-1");
    expect(s).not.toContain("LEAK-2");
    expect(s).not.toContain("LEAK-3");
    expect(out.questions).toEqual([{ question: "Q?", options: [{ label: "A", description: "d" }] }]);
  });

  it("drops unknown top-level fields from AskUserQuestion input", () => {
    const out = sanitizeToolInput("AskUserQuestion", { questions: [], leak: "LEAK-4" });
    expect("leak" in out).toBe(false);
    expect(out.questions).toEqual([]);
  });

  it("keeps string options as strings", () => {
    const out = sanitizeToolInput("AskUserQuestion", {
      questions: [{ question: "Pick", options: ["one", "two"] }],
    });
    expect(out.questions).toEqual([{ question: "Pick", options: ["one", "two"] }]);
  });

  it("replaces non-object, non-string options with empty objects", () => {
    const out = sanitizeToolInput("AskUserQuestion", {
      questions: [{ question: "Pick", options: [null, 5, { label: "ok" }] }],
    });
    expect(out.questions).toEqual([{ question: "Pick", options: [{}, {}, { label: "ok" }] }]);
  });

  it("ignores non-object questions entries", () => {
    const out = sanitizeToolInput("AskUserQuestion", { questions: ["str", null, { question: "real" }] });
    expect(out.questions).toEqual([{ question: "real" }]);
  });

  it("caps question text at 200 chars and header at 100", () => {
    const out = sanitizeToolInput("AskUserQuestion", {
      questions: [{ question: "q".repeat(900), header: "h".repeat(300) }],
    });
    const q = out.questions as Array<Record<string, unknown>>;
    expect(q[0]!.question).toBe("q".repeat(200));
    expect(q[0]!.header).toBe("h".repeat(100));
  });

  it("caps questions at 10 and options at 20", () => {
    const questions = Array.from({ length: 15 }, (_, i) => ({
      question: `Q${i}`,
      options: Array.from({ length: 30 }, (_, j) => ({ label: `O${j}` })),
    }));
    const out = sanitizeToolInput("AskUserQuestion", { questions });
    const qs = out.questions as Array<{ options: unknown[] }>;
    expect(qs).toHaveLength(10);
    expect(qs[0]!.options).toHaveLength(20);
  });

  it("returns an empty questions list when questions is not an array", () => {
    expect(sanitizeToolInput("AskUserQuestion", { questions: "nope" }).questions).toEqual([]);
    expect(sanitizeToolInput("AskUserQuestion", {}).questions).toEqual([]);
  });

  it("only sets multiSelect when it is a boolean", () => {
    const out = sanitizeToolInput("AskUserQuestion", { questions: [{ question: "Q", multiSelect: "yes" }] });
    expect(out.questions).toEqual([{ question: "Q" }]);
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
    const out = sanitizeToolInput("Bash", { timeout: 5000, run_in_background: true, replace_all: false });
    expect(out).toEqual({ timeout: 5000, run_in_background: true, replace_all: false });
  });

  it("drops allowlisted keys whose values are objects or arrays", () => {
    const out = sanitizeToolInput("Read", { file_path: ["/a"], pattern: { x: 1 } });
    expect(out).toEqual({});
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

  it("caps string values in the normalized event", () => {
    const ev = normalizeClaudeCode(
      "PostToolUse",
      base({ tool_name: "Grep", tool_input: { pattern: "z".repeat(1000) } }),
      now,
    )!;
    expect(ev.tool?.input.pattern).toBe("z".repeat(200));
  });
});
