import { describe, expect, it } from "vitest";
import { formatClaudeCode } from "../src/daemon/format/claudeCode.js";
import type { HookAction, NativeHookOutput } from "../src/shared/schema.js";

const DID = "dec-1";
const ANSWER = "Yes, use pnpm.";
const REASON = "Stay on the goal: fix the failing parser test.";
const CONTEXT = "Goal: ship the formatter tests.";
const QUESTION = "Should I drop the table?";

const allow: HookAction = { action: "allow" };
const deny: HookAction = { action: "deny", reason: REASON };
const inject: HookAction = { action: "inject", context: CONTEXT };
const answer: HookAction = { action: "answer", answer: ANSWER, decisionId: DID };
const escalate: HookAction = { action: "escalate", question: QUESTION, decisionId: DID };
const ALL_ACTIONS: Record<string, HookAction> = { allow, deny, inject, answer, escalate };

function parse(out: NativeHookOutput): any {
  expect(out.stdout).toBeTypeOf("string");
  return JSON.parse(out.stdout as string);
}

function expectNoOutput(out: NativeHookOutput): void {
  expect(out.exitCode).toBe(0);
  expect(out.stdout).toBeUndefined();
}

describe("formatClaudeCode: Stop", () => {
  it("answer -> block decision with the answer as reason", () => {
    const out = formatClaudeCode("Stop", answer);
    expect(out.exitCode).toBe(0);
    expect(parse(out)).toStrictEqual({ decision: "block", reason: ANSWER });
  });

  it("answer with stopHookActive true -> no output (loop guard)", () => {
    expectNoOutput(formatClaudeCode("Stop", answer, { stopHookActive: true }));
  });

  it("answer with stopHookActive false -> still blocks", () => {
    const out = formatClaudeCode("Stop", answer, { stopHookActive: false });
    expect(parse(out)).toStrictEqual({ decision: "block", reason: ANSWER });
  });

  it("deny (done-check) -> block decision with the reason, exit 0", () => {
    const out = formatClaudeCode("Stop", deny);
    expect(out.exitCode).toBe(0);
    expect(out.stderr).toBeUndefined();
    expect(parse(out)).toStrictEqual({ decision: "block", reason: REASON });
  });

  it("deny with stopHookActive true -> allow (never block twice)", () => {
    expectNoOutput(formatClaudeCode("Stop", deny, { stopHookActive: true }));
  });

  it("deny with stopHookActive false/absent -> blocks", () => {
    expect(parse(formatClaudeCode("Stop", deny, { stopHookActive: false }))).toStrictEqual({ decision: "block", reason: REASON });
    expect(parse(formatClaudeCode("Stop", deny, {}))).toStrictEqual({ decision: "block", reason: REASON });
  });

  it("deny with an empty or non-string reason fails open", () => {
    expectNoOutput(formatClaudeCode("Stop", { action: "deny", reason: "" }));
    expectNoOutput(formatClaudeCode("Stop", { action: "deny", reason: 7 as unknown as string }));
  });

  it("deny reason with quotes/newlines round-trips through JSON", () => {
    const reason = 'Not done: "tests" failing\nrun npm test';
    expect(parse(formatClaudeCode("Stop", { action: "deny", reason }))).toStrictEqual({ decision: "block", reason });
  });

  it.each(["escalate", "inject", "allow"] as const)("%s -> no output", (k) => {
    expectNoOutput(formatClaudeCode("Stop", ALL_ACTIONS[k]!));
  });
});

describe("formatClaudeCode: PreToolUse", () => {
  it("deny -> hookSpecificOutput deny with reason", () => {
    const out = formatClaudeCode("PreToolUse", deny);
    expect(out.exitCode).toBe(0);
    expect(parse(out)).toStrictEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: REASON,
      },
    });
  });

  it("answer -> same deny shape with answer as reason", () => {
    const out = formatClaudeCode("PreToolUse", answer);
    expect(out.exitCode).toBe(0);
    expect(parse(out)).toStrictEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: ANSWER,
      },
    });
  });

  it("inject -> hookSpecificOutput additionalContext", () => {
    const out = formatClaudeCode("PreToolUse", inject);
    expect(out.exitCode).toBe(0);
    expect(parse(out)).toStrictEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: CONTEXT,
      },
    });
  });

  it("escalate -> ask (holds the call) with the question as the reason", () => {
    const out = formatClaudeCode("PreToolUse", escalate);
    expect(out.exitCode).toBe(0);
    expect(parse(out)).toStrictEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        permissionDecisionReason: QUESTION,
      },
    });
  });

  it("escalate with an empty or non-string question fails open", () => {
    expectNoOutput(formatClaudeCode("PreToolUse", { action: "escalate", question: "", decisionId: DID }));
    expectNoOutput(formatClaudeCode("PreToolUse", { action: "escalate", question: 5 as unknown as string, decisionId: DID }));
  });

  it("PermissionRequest escalate -> no output (the normal dialog is the hold)", () => {
    expectNoOutput(formatClaudeCode("PermissionRequest", escalate));
  });

  it("escalate on Stop is still no output", () => {
    expectNoOutput(formatClaudeCode("Stop", escalate));
  });

  it.each(["allow"] as const)("%s -> no output", (k) => {
    expectNoOutput(formatClaudeCode("PreToolUse", ALL_ACTIONS[k]!));
  });
});

describe("formatClaudeCode: PermissionRequest", () => {
  it("deny -> hookSpecificOutput decision deny with message", () => {
    const out = formatClaudeCode("PermissionRequest", deny);
    expect(out.exitCode).toBe(0);
    expect(parse(out)).toStrictEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: REASON },
      },
    });
  });

  it.each(["allow", "inject", "answer", "escalate"] as const)("%s -> no output", (k) => {
    expectNoOutput(formatClaudeCode("PermissionRequest", ALL_ACTIONS[k]!));
  });
});

describe("formatClaudeCode: SessionStart and UserPromptSubmit", () => {
  for (const ev of ["SessionStart", "UserPromptSubmit"] as const) {
    it(`${ev} inject -> plain stdout equal to context`, () => {
      const out = formatClaudeCode(ev, inject);
      expect(out).toStrictEqual({ stdout: CONTEXT, exitCode: 0 });
    });

    it(`${ev} non-inject actions -> no output`, () => {
      for (const k of ["allow", "deny", "answer", "escalate"] as const) {
        expectNoOutput(formatClaudeCode(ev, ALL_ACTIONS[k]!));
      }
    });
  }
});

describe("formatClaudeCode: events with no output", () => {
  const silent = ["PreCompact", "PostToolUse", "SessionEnd", "Notification", "SomeFutureEvent", ""];
  const every: HookAction[] = [allow, deny, inject, answer, escalate];

  for (const ev of silent) {
    it(`${JSON.stringify(ev)} -> no output for every action`, () => {
      for (const action of every) {
        expect(formatClaudeCode(ev, action)).toStrictEqual({ exitCode: 0 });
      }
    });
  }
});

describe("formatClaudeCode: allow is always silent", () => {
  const events = [
    "Stop",
    "PreToolUse",
    "PermissionRequest",
    "SessionStart",
    "UserPromptSubmit",
    "PreCompact",
    "Unknown",
  ];
  it("allow yields no output for every event and option", () => {
    for (const ev of events) {
      for (const opts of [undefined, { stopHookActive: true }, { stopHookActive: false }]) {
        expect(formatClaudeCode(ev, allow, opts)).toStrictEqual({ exitCode: 0 });
      }
    }
  });
});

describe("formatClaudeCode: empty or non-string payloads are no-ops", () => {
  const bad: Array<[string, HookAction]> = [
    ["Stop", { action: "answer", answer: "", decisionId: DID }],
    ["Stop", { action: "answer", answer: 42 as unknown as string, decisionId: DID }],
    ["Stop", { action: "answer", answer: undefined as unknown as string, decisionId: DID }],
    ["PreToolUse", { action: "deny", reason: "" }],
    ["PreToolUse", { action: "deny", reason: null as unknown as string }],
    ["PreToolUse", { action: "answer", answer: "", decisionId: DID }],
    ["PreToolUse", { action: "inject", context: "" }],
    ["PreToolUse", { action: "inject", context: { a: 1 } as unknown as string }],
    ["PermissionRequest", { action: "deny", reason: "" }],
    ["PermissionRequest", { action: "deny", reason: ["x"] as unknown as string }],
    ["SessionStart", { action: "inject", context: "" }],
    ["SessionStart", { action: "inject", context: undefined as unknown as string }],
    ["UserPromptSubmit", { action: "inject", context: "" }],
    ["UserPromptSubmit", { action: "inject", context: 7 as unknown as string }],
  ];

  for (const [ev, action] of bad) {
    it(`${ev} with ${JSON.stringify(action)} -> no output`, () => {
      expectNoOutput(formatClaudeCode(ev, action));
    });
  }
});

describe("formatClaudeCode: robustness", () => {
  it("never throws on null, undefined, or non-object actions", () => {
    for (const action of [null, undefined, 0, "deny", 42, [], true]) {
      for (const ev of ["Stop", "PreToolUse", "PermissionRequest", "SessionStart", "Weird"]) {
        expect(() => formatClaudeCode(ev, action as unknown as HookAction)).not.toThrow();
        expect(formatClaudeCode(ev, action as unknown as HookAction)).toStrictEqual({ exitCode: 0 });
      }
    }
  });

  it("handles unknown action names without output", () => {
    const weird = { action: "explode", reason: REASON } as unknown as HookAction;
    for (const ev of ["Stop", "PreToolUse", "PermissionRequest", "SessionStart"]) {
      expectNoOutput(formatClaudeCode(ev, weird));
    }
  });

  it("does not throw on circular action objects", () => {
    const circ: Record<string, unknown> = { action: "deny" };
    circ.reason = circ;
    circ.self = circ;
    expect(() => formatClaudeCode("PreToolUse", circ as unknown as HookAction)).not.toThrow();
    expectNoOutput(formatClaudeCode("PreToolUse", circ as unknown as HookAction));
    expectNoOutput(formatClaudeCode("PermissionRequest", circ as unknown as HookAction));
  });

  it("does not throw on circular reason/answer/context values in JSON-bearing paths", () => {
    const circ: Record<string, unknown> = {};
    circ.loop = circ;
    const a = { action: "answer", answer: circ, decisionId: DID } as unknown as HookAction;
    expectNoOutput(formatClaudeCode("Stop", a));
    expectNoOutput(formatClaudeCode("PreToolUse", a));
  });

  it("weird event names never throw and produce no output", () => {
    const names = [
      "__proto__",
      "constructor",
      "toString",
      "hasOwnProperty",
      "stop",
      "STOP",
      " Stop",
      "Stop\n",
      "PreToolUse\u0000",
      "🙂",
      "x".repeat(10_000),
    ];
    for (const ev of names) {
      for (const action of [deny, inject, answer]) {
        expect(() => formatClaudeCode(ev, action)).not.toThrow();
        expectNoOutput(formatClaudeCode(ev, action));
      }
    }
  });

  it("non-string event names (null, numbers, objects) do not throw", () => {
    for (const ev of [null, undefined, 0, {}, []] as unknown[]) {
      expect(() => formatClaudeCode(ev as string, deny)).not.toThrow();
      expectNoOutput(formatClaudeCode(ev as string, deny));
    }
  });

  it("exitCode is never 2 across the full matrix", () => {
    const events = [
      "Stop",
      "PreToolUse",
      "PermissionRequest",
      "SessionStart",
      "UserPromptSubmit",
      "PreCompact",
      "PostToolUse",
      "SessionEnd",
      "Notification",
      "Unknown",
    ];
    const actions: Array<HookAction | null> = [null, allow, deny, inject, answer, escalate];
    for (const ev of events) {
      for (const action of actions) {
        for (const opts of [undefined, { stopHookActive: true }, { stopHookActive: false }]) {
          const out = formatClaudeCode(ev, action as HookAction, opts);
          expect(out.exitCode).toBe(0);
          expect(out.exitCode).not.toBe(2);
        }
      }
    }
  });

  it("JSON outputs contain only valid JSON and no stray text", () => {
    const events = ["Stop", "PreToolUse", "PermissionRequest"];
    const actions: HookAction[] = [deny, inject, answer];
    for (const ev of events) {
      for (const action of actions) {
        const out = formatClaudeCode(ev, action, { stopHookActive: false });
        if (out.stdout !== undefined) {
          expect(() => JSON.parse(out.stdout as string)).not.toThrow();
          expect(out.stdout!.trim().startsWith("{")).toBe(true);
          expect(out.stdout!.trim().endsWith("}")).toBe(true);
        }
      }
    }
  });
});

describe("formatClaudeCode: special characters survive JSON round-trip", () => {
  const tricky = [
    'He said "stop" and left',
    "line one\nline two\r\nline three\ttabbed",
    "backslash \\ and \\n literal",
    "unicode: café — 日本語 🙂    ",
    "control \u0001 char",
    "</script><b>html</b>",
    "{\"nested\": [1, 2, \"three\"]}",
  ];

  for (const text of tricky) {
    it(`Stop answer round-trips: ${JSON.stringify(text)}`, () => {
      const out = formatClaudeCode("Stop", { action: "answer", answer: text, decisionId: DID });
      expect(parse(out)).toStrictEqual({ decision: "block", reason: text });
    });

    it(`PreToolUse deny round-trips: ${JSON.stringify(text)}`, () => {
      const out = formatClaudeCode("PreToolUse", { action: "deny", reason: text });
      expect(parse(out).hookSpecificOutput.permissionDecisionReason).toBe(text);
    });

    it(`PreToolUse answer round-trips: ${JSON.stringify(text)}`, () => {
      const out = formatClaudeCode("PreToolUse", { action: "answer", answer: text, decisionId: DID });
      expect(parse(out).hookSpecificOutput.permissionDecisionReason).toBe(text);
    });

    it(`PreToolUse inject round-trips: ${JSON.stringify(text)}`, () => {
      const out = formatClaudeCode("PreToolUse", { action: "inject", context: text });
      expect(parse(out).hookSpecificOutput.additionalContext).toBe(text);
    });

    it(`PermissionRequest deny round-trips: ${JSON.stringify(text)}`, () => {
      const out = formatClaudeCode("PermissionRequest", { action: "deny", reason: text });
      expect(parse(out).hookSpecificOutput.decision.message).toBe(text);
    });

    it(`SessionStart inject passes plain text through unchanged: ${JSON.stringify(text)}`, () => {
      const out = formatClaudeCode("SessionStart", { action: "inject", context: text });
      expect(out).toStrictEqual({ stdout: text, exitCode: 0 });
    });
  }
});
