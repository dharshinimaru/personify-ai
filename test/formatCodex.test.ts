import { describe, expect, it } from "vitest";
import { format } from "../src/daemon/format/codex.js";
import type { HookAction } from "../src/shared/schema.js";

const DID = "dec-1";
const allow: HookAction = { action: "allow" };
const deny: HookAction = { action: "deny", reason: "off course" };
const inject: HookAction = { action: "inject", context: "remember the goal" };
const answer: HookAction = { action: "answer", answer: "use pnpm", decisionId: DID };
const escalate: HookAction = { action: "escalate", question: "drop the table?", decisionId: DID };
const ACTIONS: HookAction[] = [allow, deny, inject, answer, escalate];

const EVENTS = [
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
  "PreCompact",
  "PostCompact",
  "Stop",
  "SubagentStart",
  "SubagentStop",
  "Interrupt",
  "PreModelRequest",
  "PostModelRequest",
  "Unknown",
  "",
];

describe("format: watch-only", () => {
  it("always returns { exitCode: 0 } with no stdout/stderr", () => {
    for (const ev of EVENTS) {
      for (const action of ACTIONS) {
        expect(format(ev, action)).toStrictEqual({ exitCode: 0 });
      }
    }
  });

  it("never throws on null, undefined, or garbage actions/events", () => {
    for (const action of [null, undefined, 0, "deny", 42, [], true]) {
      for (const ev of ["PreToolUse", "Stop", null, 0, {}]) {
        expect(() => format(ev as string, action as unknown as HookAction)).not.toThrow();
        expect(format(ev as string, action as unknown as HookAction)).toStrictEqual({ exitCode: 0 });
      }
    }
  });

  it("does not throw on circular action objects", () => {
    const circ: Record<string, unknown> = { action: "deny" };
    circ.reason = circ;
    expect(() => format("PreToolUse", circ as unknown as HookAction)).not.toThrow();
    expect(format("PreToolUse", circ as unknown as HookAction)).toStrictEqual({ exitCode: 0 });
  });

  it("exitCode is never 2", () => {
    for (const ev of EVENTS) {
      for (const action of ACTIONS) {
        expect(format(ev, action).exitCode).not.toBe(2);
      }
    }
  });
});
