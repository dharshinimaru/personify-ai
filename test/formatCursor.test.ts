import { describe, expect, it } from "vitest";
import { format } from "../src/daemon/format/cursor.js";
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

function parse(out: NativeHookOutput): unknown {
  expect(out.stdout).toBeTypeOf("string");
  return JSON.parse(out.stdout as string);
}

function expectNoOutput(out: NativeHookOutput): void {
  expect(out.exitCode).toBe(0);
  expect(out.stdout).toBeUndefined();
}

describe("format: permission hooks (before* / preToolUse)", () => {
  const events = ["preToolUse", "beforeShellExecution", "beforeMCPExecution"] as const;

  for (const ev of events) {
    it(`${ev} deny -> permission deny with user_message and agent_message`, () => {
      const out = format(ev, deny);
      expect(out.exitCode).toBe(0);
      expect(parse(out)).toStrictEqual({
        permission: "deny",
        user_message: REASON,
        agent_message: REASON,
      });
    });

    it.each(["allow", "inject"] as const)(`${ev} %s -> no output`, (k) => {
      expectNoOutput(format(ev, ALL_ACTIONS[k]!));
    });
  }

  for (const ev of ["preToolUse", "beforeShellExecution"] as const) {
    it(`${ev} escalate -> deny, telling the agent to wait for the user`, () => {
      const msg = `Waiting on the user to approve: ${QUESTION}`;
      const out = format(ev, escalate);
      expect(out.exitCode).toBe(0);
      expect(parse(out)).toStrictEqual({ permission: "deny", user_message: msg, agent_message: msg });
    });

    it(`${ev} escalate with an empty question fails open`, () => {
      expectNoOutput(format(ev, { action: "escalate", question: "", decisionId: DID }));
    });
  }

  it("beforeMCPExecution / beforeReadFile escalate -> no output (not held)", () => {
    expectNoOutput(format("beforeMCPExecution", escalate));
    expectNoOutput(format("beforeReadFile", escalate));
  });

  it("preToolUse answer -> permission deny with the answer as messages", () => {
    const out = format("preToolUse", answer);
    expect(out.exitCode).toBe(0);
    expect(parse(out)).toStrictEqual({
      permission: "deny",
      user_message: ANSWER,
      agent_message: ANSWER,
    });
  });

  it("beforeShellExecution/beforeMCPExecution answer -> no output (not a question hook)", () => {
    expectNoOutput(format("beforeShellExecution", answer));
    expectNoOutput(format("beforeMCPExecution", answer));
  });

  it("beforeReadFile deny -> permission deny with user_message only", () => {
    const out = format("beforeReadFile", deny);
    expect(out.exitCode).toBe(0);
    expect(parse(out)).toStrictEqual({
      permission: "deny",
      user_message: REASON,
    });
    expect(JSON.stringify(parse(out))).not.toContain("agent_message");
  });

  it.each(["allow", "inject", "answer", "escalate"] as const)(
    "beforeReadFile %s -> no output",
    (k) => {
      expectNoOutput(format("beforeReadFile", ALL_ACTIONS[k]!));
    },
  );
});

describe("format: beforeSubmitPrompt", () => {
  it("deny -> continue false with user_message", () => {
    const out = format("beforeSubmitPrompt", deny);
    expect(out.exitCode).toBe(0);
    expect(parse(out)).toStrictEqual({ continue: false, user_message: REASON });
  });

  it.each(["allow", "inject", "answer", "escalate"] as const)("%s -> no output", (k) => {
    expectNoOutput(format("beforeSubmitPrompt", ALL_ACTIONS[k]!));
  });
});

describe("format: sessionStart", () => {
  it("inject -> additional_context", () => {
    const out = format("sessionStart", inject);
    expect(out.exitCode).toBe(0);
    expect(parse(out)).toStrictEqual({ additional_context: CONTEXT });
  });

  it.each(["allow", "deny", "answer", "escalate"] as const)("%s -> no output", (k) => {
    expectNoOutput(format("sessionStart", ALL_ACTIONS[k]!));
  });
});

describe("format: postToolUse", () => {
  it("inject -> additional_context", () => {
    const out = format("postToolUse", inject);
    expect(out.exitCode).toBe(0);
    expect(parse(out)).toStrictEqual({ additional_context: CONTEXT });
  });

  it.each(["allow", "deny", "answer", "escalate"] as const)("%s -> no output", (k) => {
    expectNoOutput(format("postToolUse", ALL_ACTIONS[k]!));
  });
});

describe("format: stop", () => {
  it("answer -> followup_message", () => {
    const out = format("stop", answer);
    expect(out.exitCode).toBe(0);
    expect(parse(out)).toStrictEqual({ followup_message: ANSWER });
  });

  it("deny (done-check) -> followup_message with the reason", () => {
    const out = format("stop", deny);
    expect(out.exitCode).toBe(0);
    expect(parse(out)).toStrictEqual({ followup_message: REASON });
  });

  it("deny with an empty or non-string reason fails open", () => {
    expectNoOutput(format("stop", { action: "deny", reason: "" }));
    expectNoOutput(format("stop", { action: "deny", reason: 7 as unknown as string }));
  });

  it("deny reason round-trips through JSON", () => {
    const reason = 'Not done: "tests" failing\nrun npm test';
    expect(parse(format("stop", { action: "deny", reason }))).toStrictEqual({ followup_message: reason });
  });

  it.each(["allow", "inject", "escalate"] as const)("%s -> no output", (k) => {
    expectNoOutput(format("stop", ALL_ACTIONS[k]!));
  });
});

describe("format: events with no documented agent-facing output", () => {
  const silent = [
    "sessionEnd",
    "afterShellExecution",
    "afterMCPExecution",
    "afterFileEdit",
    "afterAgentResponse",
    "preCompact",
    "SomeFutureEvent",
    "",
  ];
  const every: HookAction[] = [allow, deny, inject, answer, escalate];

  for (const ev of silent) {
    it(`${JSON.stringify(ev)} -> no output for every action`, () => {
      for (const action of every) {
        expect(format(ev, action)).toStrictEqual({ exitCode: 0 });
      }
    });
  }
});

describe("format: allow is always silent", () => {
  const events = [
    "preToolUse",
    "beforeShellExecution",
    "beforeMCPExecution",
    "beforeReadFile",
    "beforeSubmitPrompt",
    "sessionStart",
    "postToolUse",
    "stop",
    "preCompact",
    "Unknown",
  ];
  it("allow yields no output for every event", () => {
    for (const ev of events) {
      expect(format(ev, allow)).toStrictEqual({ exitCode: 0 });
    }
  });
});

describe("format: empty or non-string payloads are no-ops", () => {
  const bad: Array<[string, HookAction]> = [
    ["stop", { action: "answer", answer: "", decisionId: DID }],
    ["stop", { action: "answer", answer: 42 as unknown as string, decisionId: DID }],
    ["preToolUse", { action: "deny", reason: "" }],
    ["preToolUse", { action: "deny", reason: null as unknown as string }],
    ["preToolUse", { action: "answer", answer: "", decisionId: DID }],
    ["beforeReadFile", { action: "deny", reason: "" }],
    ["beforeSubmitPrompt", { action: "deny", reason: "" }],
    ["sessionStart", { action: "inject", context: "" }],
    ["sessionStart", { action: "inject", context: undefined as unknown as string }],
    ["postToolUse", { action: "inject", context: "" }],
    ["beforeShellExecution", { action: "deny", reason: ["x"] as unknown as string }],
  ];

  for (const [ev, action] of bad) {
    it(`${ev} with ${JSON.stringify(action)} -> no output`, () => {
      expectNoOutput(format(ev, action));
    });
  }
});

describe("format: robustness", () => {
  it("never throws on null, undefined, or non-object actions", () => {
    for (const action of [null, undefined, 0, "deny", 42, [], true]) {
      for (const ev of ["preToolUse", "beforeShellExecution", "sessionStart", "stop", "Weird"]) {
        expect(() => format(ev, action as unknown as HookAction)).not.toThrow();
        expect(format(ev, action as unknown as HookAction)).toStrictEqual({ exitCode: 0 });
      }
    }
  });

  it("handles unknown action names without output", () => {
    const weird = { action: "explode", reason: REASON } as unknown as HookAction;
    for (const ev of ["preToolUse", "beforeShellExecution", "sessionStart", "stop"]) {
      expectNoOutput(format(ev, weird));
    }
  });

  it("does not throw on circular action objects", () => {
    const circ: Record<string, unknown> = { action: "deny" };
    circ.reason = circ;
    circ.self = circ;
    expect(() => format("preToolUse", circ as unknown as HookAction)).not.toThrow();
    expectNoOutput(format("preToolUse", circ as unknown as HookAction));
    expectNoOutput(format("beforeShellExecution", circ as unknown as HookAction));
  });

  it("weird event names never throw and produce no output", () => {
    const names = [
      "__proto__",
      "constructor",
      "PreToolUse",
      "STOP",
      " stop",
      "stop\n",
      "🙂",
      "x".repeat(10_000),
    ];
    for (const ev of names) {
      for (const action of [deny, inject, answer]) {
        expect(() => format(ev, action)).not.toThrow();
        expectNoOutput(format(ev, action));
      }
    }
  });

  it("non-string event names (null, numbers, objects) do not throw", () => {
    for (const ev of [null, undefined, 0, {}, []] as unknown[]) {
      expect(() => format(ev as string, deny)).not.toThrow();
      expectNoOutput(format(ev as string, deny));
    }
  });

  it("exitCode is never 2 across the full matrix", () => {
    const events = [
      "preToolUse",
      "beforeShellExecution",
      "beforeMCPExecution",
      "beforeReadFile",
      "beforeSubmitPrompt",
      "sessionStart",
      "sessionEnd",
      "postToolUse",
      "stop",
      "preCompact",
      "afterAgentResponse",
      "Unknown",
    ];
    const actions: Array<HookAction | null> = [null, allow, deny, inject, answer, escalate];
    for (const ev of events) {
      for (const action of actions) {
        const out = format(ev, action as HookAction);
        expect(out.exitCode).toBe(0);
        expect(out.exitCode).not.toBe(2);
      }
    }
  });

  it("JSON outputs contain only valid JSON and documented snake_case keys", () => {
    const out = format("beforeShellExecution", deny);
    const body = parse(out) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["agent_message", "permission", "user_message"]);
    expect("userMessage" in body).toBe(false);
    expect("agentMessage" in body).toBe(false);
  });
});

describe("format: special characters survive JSON round-trip", () => {
  const tricky = [
    'He said "stop" and left',
    "line one\nline two\r\nline three\ttabbed",
    "backslash \\ and \\n literal",
    "unicode: café — 日本語 🙂",
    "control \u0001 char",
    "</script><b>html</b>",
    '{"nested": [1, 2, "three"]}',
  ];

  for (const text of tricky) {
    it(`preToolUse deny round-trips: ${JSON.stringify(text)}`, () => {
      const out = format("preToolUse", { action: "deny", reason: text });
      expect((parse(out) as { agent_message: string }).agent_message).toBe(text);
    });

    it(`sessionStart inject round-trips: ${JSON.stringify(text)}`, () => {
      const out = format("sessionStart", { action: "inject", context: text });
      expect((parse(out) as { additional_context: string }).additional_context).toBe(text);
    });

    it(`stop answer round-trips: ${JSON.stringify(text)}`, () => {
      const out = format("stop", { action: "answer", answer: text, decisionId: DID });
      expect((parse(out) as { followup_message: string }).followup_message).toBe(text);
    });
  }
});
