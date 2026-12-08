import { redactCommand } from "../src/daemon/normalize/redactCommand.js";
import { describe, expect, it } from "vitest";
import { normalize, sanitizeToolInput } from "../src/daemon/normalize/codex.js";

const FIXED = new Date("2026-01-02T03:04:05.000Z");
const now = () => FIXED;
const SID = "thr_123";
const CWD = "/Users/someone/projects/my-repo";
const TP = "/Users/someone/.codex/rollout.jsonl";

const base = (extra: Record<string, unknown> = {}) => ({
  session_id: SID,
  cwd: CWD,
  transcript_path: TP,
  ...extra,
});

describe("normalize: lifecycle events", () => {
  it("maps SessionStart with each schema source", () => {
    for (const source of ["startup", "resume", "clear", "compact"] as const) {
      const ev = normalize("SessionStart", base({ source }), now);
      expect(ev).not.toBeNull();
      expect(ev!.kind).toBe("session_start");
      expect(ev!.source).toBe(source);
      expect(ev!.agent).toBe("codex");
    }
  });

  it("maps Codex fork source to startup (not in SessionStartSource)", () => {
    expect(normalize("SessionStart", base({ source: "fork" }), now)!.source).toBe("startup");
    expect(normalize("SessionStart", base({ source: "bogus" }), now)!.source).toBe("startup");
    expect(normalize("SessionStart", base(), now)!.source).toBe("startup");
  });

  it("maps UserPromptSubmit, PreCompact, PostCompact, Stop, SessionEnd", () => {
    expect(normalize("UserPromptSubmit", base({ prompt: "hi" }), now)!.kind).toBe("prompt_submit");
    expect(normalize("PreCompact", base({ trigger: "auto" }), now)!.kind).toBe("pre_compact");
    expect(normalize("PostCompact", base({ trigger: "manual" }), now)!.kind).toBe("post_compact");
    expect(normalize("Stop", base({ stop_hook_active: false }), now)!.kind).toBe("stop");
    expect(normalize("SessionEnd", base({ reason: "other" }), now)!.kind).toBe("session_end");
  });

  it("maps observational extras to notification", () => {
    expect(normalize("SubagentStart", base({ agent_type: "explorer" }), now)!.kind).toBe("notification");
    expect(normalize("SubagentStop", base({ agent_type: "explorer" }), now)!.kind).toBe("notification");
    expect(normalize("Interrupt", base({ turn_id: "t1" }), now)!.kind).toBe("notification");
    expect(normalize("PreModelRequest", base({ model: "gpt-5" }), now)!.kind).toBe("notification");
    expect(normalize("PostModelRequest", base({ status: "completed" }), now)!.kind).toBe("notification");
  });

  it("maps PreToolUse, PostToolUse and PermissionRequest with tool name", () => {
    const pre = normalize("PreToolUse", base({ tool_name: "Bash", tool_input: { command: "ls" } }), now);
    const post = normalize("PostToolUse", base({ tool_name: "apply_patch", tool_input: { command: "***" } }), now);
    const perm = normalize("PermissionRequest", base({ tool_name: "Bash", tool_input: {} }), now);
    expect(pre!.kind).toBe("pre_tool");
    expect(pre!.tool?.name).toBe("Bash");
    expect(post!.kind).toBe("post_tool");
    expect(post!.tool?.name).toBe("apply_patch");
    expect(perm!.kind).toBe("permission_request");
  });

  it("sets agent, sessionId, cwd, repo, transcriptPath", () => {
    const ev = normalize("Stop", base(), now)!;
    expect(ev.agent).toBe("codex");
    expect(ev.sessionId).toBe(SID);
    expect(ev.cwd).toBe(CWD);
    expect(ev.repo).toBe("my-repo");
    expect(ev.transcriptPath).toBe(TP);
  });

  it("uses the injected now() for the timestamp", () => {
    expect(normalize("Stop", base(), now)!.timestamp).toBe("2026-01-02T03:04:05.000Z");
  });

  it("uses the real clock when no now is injected", () => {
    const before = Date.now();
    const ev = normalize("Stop", base())!;
    const after = Date.now();
    const t = Date.parse(ev.timestamp);
    expect(t).toBeGreaterThanOrEqual(before);
    expect(t).toBeLessThanOrEqual(after);
  });

  it("generates unique ids per event", () => {
    const a = normalize("Stop", base(), now)!;
    const b = normalize("Stop", base(), now)!;
    expect(a.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(b.id).not.toBe(a.id);
  });

  it("omits repo and transcriptPath when absent", () => {
    const ev = normalize("Stop", { session_id: SID }, now)!;
    expect(ev.cwd).toBe("");
    expect("repo" in ev).toBe(false);
    expect("transcriptPath" in ev).toBe(false);
  });

  it("derives repo from the last path segment, tolerating a trailing slash", () => {
    expect(normalize("Stop", base({ cwd: "/a/b/repo-x/" }), now)!.repo).toBe("repo-x");
  });

  it("does not set source on non-session events", () => {
    expect("source" in normalize("Stop", base({ source: "resume" }), now)!).toBe(false);
  });

  it("does not set tool or promptSummary on events that do not carry them", () => {
    const stop = normalize("Stop", base({ tool_name: "Bash", prompt: "x" }), now)!;
    expect("tool" in stop).toBe(false);
    expect("promptSummary" in stop).toBe(false);
  });
});

describe("normalize: event name resolution", () => {
  it("falls back to payload.hook_event_name when nativeEvent is empty", () => {
    expect(normalize("", base({ hook_event_name: "Stop" }), now)!.kind).toBe("stop");
  });

  it("prefers nativeEvent over payload.hook_event_name", () => {
    expect(normalize("Stop", base({ hook_event_name: "SessionEnd" }), now)!.kind).toBe("stop");
  });

  it("returns null when neither name is available", () => {
    expect(normalize("", base(), now)).toBeNull();
  });
});

describe("normalize: null cases", () => {
  it("returns null for a non-object payload", () => {
    for (const p of [null, undefined, "string", 42, true, [], ["Stop"]]) {
      expect(normalize("Stop", p, now)).toBeNull();
    }
  });

  it("returns null for an unknown event", () => {
    expect(normalize("NotAnEvent", base(), now)).toBeNull();
    expect(normalize("stop", base(), now)).toBeNull();
    expect(normalize("beforeShellExecution", base(), now)).toBeNull();
  });

  it("returns null when session_id is missing, empty, or not a string", () => {
    expect(normalize("Stop", { cwd: CWD }, now)).toBeNull();
    expect(normalize("Stop", base({ session_id: "" }), now)).toBeNull();
    expect(normalize("Stop", base({ session_id: 123 }), now)).toBeNull();
  });

  it("returns null for a tool event without tool_name", () => {
    expect(normalize("PreToolUse", base({ tool_input: {} }), now)).toBeNull();
    expect(normalize("PostToolUse", base({ tool_name: "" }), now)).toBeNull();
    expect(normalize("PermissionRequest", base({ tool_name: 7 }), now)).toBeNull();
  });
});

describe("normalize: never throws", () => {
  it("returns null for a throwing getter on the payload", () => {
    const payload = {};
    Object.defineProperty(payload, "session_id", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    expect(() => normalize("Stop", payload, now)).not.toThrow();
    expect(normalize("Stop", payload, now)).toBeNull();
  });

  it("returns null when the injected now() throws", () => {
    expect(
      normalize("Stop", base(), () => {
        throw new Error("clock broke");
      }),
    ).toBeNull();
  });

  it("handles circular payloads without throwing", () => {
    const payload: Record<string, unknown> = base({ tool_name: "Bash" });
    payload.self = payload;
    const toolInput: Record<string, unknown> = { command: "echo hi" };
    toolInput.loop = toolInput;
    payload.tool_input = toolInput;
    expect(() => normalize("PreToolUse", payload, now)).not.toThrow();
    const ev = normalize("PreToolUse", payload, now);
    expect(ev!.tool?.input.command).toBe(redactCommand("echo hi").command);
    expect(() => JSON.stringify(ev)).not.toThrow();
  });

  it("tolerates non-object tool_input", () => {
    for (const ti of [null, "str", 5, ["a"]]) {
      const ev = normalize("PreToolUse", base({ tool_name: "Bash", tool_input: ti }), now);
      expect(ev!.tool?.input).toEqual({});
    }
  });
});

describe("PRIVACY: prompts and assistant text", () => {
  it("records promptSummary as exactly 'prompt (<N> chars)'", () => {
    const prompt = "Please refactor the billing module to use Stripe v3";
    const ev = normalize("UserPromptSubmit", base({ prompt }), now)!;
    expect(ev.promptSummary).toBe(`prompt (${prompt.length} chars)`);
  });

  it("reports 0 chars for an empty or missing prompt", () => {
    expect(normalize("UserPromptSubmit", base({ prompt: "" }), now)!.promptSummary).toBe(
      "prompt (0 chars)",
    );
    expect(normalize("UserPromptSubmit", base(), now)!.promptSummary).toBe("prompt (0 chars)");
  });

  it("never includes the raw prompt text in the serialized event", () => {
    const secret = "SECRET-PROMPT-7f3a9c-do-not-store";
    const ev = normalize("UserPromptSubmit", base({ prompt: secret }), now)!;
    expect(JSON.stringify(ev)).not.toContain(secret);
  });

  it("never includes last_assistant_message from Stop", () => {
    const secret = "ASSISTANT-TEXT-SECRET-55";
    const ev = normalize("Stop", base({ last_assistant_message: secret, stop_hook_active: true }), now)!;
    expect(JSON.stringify(ev)).not.toContain(secret);
    expect(JSON.stringify(ev)).not.toContain("last_assistant_message");
  });
});

describe("PRIVACY: tool responses and content", () => {
  it("never includes tool_response", () => {
    const secret = "TOOL-RESPONSE-SECRET-4411";
    const ev = normalize(
      "PostToolUse",
      base({
        tool_name: "Bash",
        tool_input: { command: "cat .env" },
        tool_response: { stdout: secret },
      }),
      now,
    )!;
    expect(JSON.stringify(ev)).not.toContain(secret);
    expect(JSON.stringify(ev)).not.toContain("tool_response");
  });

  it("redacts Bash/apply_patch commands like the other agents", () => {
    const cmd = "curl -H 'Authorization: Bearer sk-SECRETTOKEN123456789' https://x.example/a?k=SECRETVALUE";
    const out = sanitizeToolInput("Bash", { command: cmd });
    expect(out.command).toBe(redactCommand(cmd).command);
    expect(JSON.stringify(out)).not.toContain("SECRETTOKEN");
    expect(JSON.stringify(sanitizeToolInput("apply_patch", { command: cmd }))).not.toContain("SECRETTOKEN");
  });

  it("drops non-allowlisted keys", () => {
    expect(sanitizeToolInput("Bash", { command: "ls", secret_token: "TOKEN-ABC" })).toEqual({
      command: "ls",
      command_truncated: false,
    });
  });

  it("keeps PermissionRequest description but not arbitrary extras", () => {
    const out = sanitizeToolInput("Bash", { description: "needs network", extra: "LEAK" });
    expect(out).toEqual({ description: "needs network" });
  });
});
