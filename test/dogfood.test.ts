import { describe, expect, it } from "vitest";
import { Dogfood, type DogfoodClient } from "../src/daemon/dogfood.js";
import { handleEvent } from "../src/daemon/server.js";
import { normalizeClaudeCode } from "../src/daemon/normalize/claudeCode.js";
import type { DecideRequest, ReportOutcomeRequest } from "../src/shared/decision.js";

const SID = "00000000-0000-4000-8000-000000000001";
const CWD = "/Users/someone/secret-project-name";

function mock(opts: { failDecide?: boolean; hang?: boolean } = {}) {
  const decides: DecideRequest[] = [];
  const reports: ReportOutcomeRequest[] = [];
  let n = 0;
  const client: DogfoodClient = {
    async decide(req) {
      decides.push(req);
      if (opts.hang) return new Promise(() => undefined);
      if (opts.failDecide) throw new Error("api down");
      return { decision_id: `dec_${++n}`, answers: {}, action: "ask", threshold: 0.9, why: "", latency_ms: 1, engine_version: "v0", shadow: true };
    },
    async reportOutcome(req) {
      reports.push(req);
      return { ok: true, outcome_id: "out_1", applied: true };
    },
  };
  return { client, decides, reports };
}

function setup(m = mock(), extra: { now?: () => number } = {}) {
  const d = new Dogfood({ client: m.client, user: "usr_f", agent: "agt_c", ...extra });
  const fire = (native: string, payload: Record<string, unknown>) => {
    const full = { session_id: SID, cwd: CWD, hook_event_name: native, ...payload };
    const ev = normalizeClaudeCode(native, full);
    if (ev) d.observe(ev, full, native);
  };
  return { d, fire, ...m };
}

describe("dogfood: permission requests", () => {
  it("decides in shadow mode with a noul question and reports accepted when the tool runs", async () => {
    const t = setup();
    t.fire("PermissionRequest", { tool_name: "Bash", tool_input: { command: "git push origin main" }, permission_mode: "default" });
    t.fire("PostToolUse", { tool_name: "Bash", tool_input: { command: "git push origin main" }, tool_response: {} });
    await t.d.idle();
    expect(t.decides).toHaveLength(1);
    const req = t.decides[0]!;
    expect(req).toMatchObject({ user: "usr_f", agent: "agt_c", domain: "coding", shadow: true });
    expect(req.questions.approve).toEqual({ type: "noul", instructions: "Would she approve this command?" });
    expect(req.state).toMatchObject({ event: "permission_request", tool: "Bash", permission_mode: "default" });
    expect(t.reports).toEqual([{ decision_id: "dec_1", outcome: "accepted", finals: { approve: true }, signal: "implicit" }]);
  });

  it("reports rejected when the user types again without the tool having run", async () => {
    const t = setup();
    t.fire("PermissionRequest", { tool_name: "Bash", tool_input: { command: "rm -rf build" } });
    t.fire("UserPromptSubmit", { prompt: "no, don't do that" });
    await t.d.idle();
    expect(t.reports).toEqual([{ decision_id: "dec_1", outcome: "rejected", finals: { approve: false }, signal: "implicit" }]);
  });

  it("a refused prompt is not approved by a later, different run of the same tool", async () => {
    const t = setup();
    // The user said "No, and tell Claude what to do differently": no tool runs, the agent carries on
    // and runs another command (allowed without a prompt). That run is not the refused one.
    t.fire("PermissionRequest", { tool_name: "Bash", tool_input: { command: "git push origin main" } });
    t.fire("PostToolUse", { tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: {} });
    await t.d.idle();
    expect(t.reports).toEqual([]); // nothing wrongly labelled accepted
    t.fire("UserPromptSubmit", { prompt: "thanks" });
    await t.d.idle();
    expect(t.reports).toEqual([{ decision_id: "dec_1", outcome: "rejected", finals: { approve: false }, signal: "implicit" }]);
  });

  it("labels an earlier refused prompt rejected when a later prompt for the same tool is asked and runs", async () => {
    const t = setup();
    t.fire("PermissionRequest", { tool_name: "Bash", tool_input: { command: "git push origin main" } }); // refused
    t.fire("PermissionRequest", { tool_name: "Bash", tool_input: { command: "git status" } }); // approved
    t.fire("PostToolUse", { tool_name: "Bash", tool_input: { command: "git status" }, tool_response: {} });
    await t.d.idle();
    expect(t.reports).toHaveLength(2);
    expect(t.reports).toContainEqual({ decision_id: "dec_1", outcome: "rejected", finals: { approve: false }, signal: "implicit" });
    expect(t.reports).toContainEqual({ decision_id: "dec_2", outcome: "accepted", finals: { approve: true }, signal: "implicit" });
  });

  it("matches a run to its own prompt even when the same tool has other prompts open", async () => {
    const t = setup();
    t.fire("PermissionRequest", { tool_name: "Edit", tool_input: { file_path: "/p/a.ts" } });
    t.fire("PostToolUse", { tool_name: "Edit", tool_input: { file_path: "/p/a.ts" }, tool_response: {} });
    await t.d.idle();
    expect(t.reports).toEqual([{ decision_id: "dec_1", outcome: "accepted", finals: { approve: true }, signal: "implicit" }]);
  });

  it("reports rejected on an interrupt", async () => {
    const t = setup();
    t.fire("PermissionRequest", { tool_name: "Bash", tool_input: { command: "sleep 100" } });
    t.fire("PostToolUseFailure", { tool_name: "Bash", tool_input: { command: "sleep 100" }, is_interrupt: true });
    await t.d.idle();
    expect(t.reports[0]).toMatchObject({ outcome: "rejected", finals: { approve: false }, signal: "implicit" });
  });

  it("reports rejected when the agent stops without running it", async () => {
    const t = setup();
    t.fire("PermissionRequest", { tool_name: "Write", tool_input: { file_path: `${CWD}/a.ts`, content: "x" } });
    t.fire("Stop", { last_assistant_message: "Okay, I won't." });
    await t.d.idle();
    expect(t.reports[0]).toMatchObject({ outcome: "rejected" });
  });

  it("a tool that ran then failed (not interrupted) still counts as approved", async () => {
    const t = setup();
    t.fire("PermissionRequest", { tool_name: "Bash", tool_input: { command: "cat nope" } });
    t.fire("PostToolUseFailure", { tool_name: "Bash", tool_input: { command: "cat nope" }, is_interrupt: false });
    await t.d.idle();
    expect(t.reports[0]).toMatchObject({ outcome: "accepted" });
  });
});

describe("dogfood: AskUserQuestion", () => {
  const ask = {
    tool_name: "AskUserQuestion",
    tool_input: {
      questions: [{ question: "Which database?", header: "DB", multiSelect: false, options: [{ label: "Postgres", description: "x" }, { label: "SQLite", description: "y" }] }],
    },
  };

  it("builds a choice question from the declared options and reports the chosen one", async () => {
    const t = setup();
    t.fire("PreToolUse", ask);
    t.fire("PostToolUse", { ...ask, tool_response: 'User has answered your questions: "Which database?"="SQLite". You can now continue.' });
    await t.d.idle();
    expect(t.decides).toHaveLength(1);
    expect(t.decides[0]!.questions.q0).toMatchObject({ type: "choice", options: ["Postgres", "SQLite"] });
    expect(t.reports).toEqual([{ decision_id: "dec_1", outcome: "accepted", final: "SQLite", finals: { q0: "SQLite" }, signal: "implicit" }]);
  });

  it("a free-text 'Other' answer is an edit with no final", async () => {
    const t = setup();
    t.fire("PreToolUse", ask);
    t.fire("PostToolUse", { ...ask, tool_response: 'answered: "Which database?"="DuckDB please"' });
    await t.d.idle();
    expect(t.reports).toEqual([{ decision_id: "dec_1", outcome: "edited", signal: "implicit" }]);
  });

  it("reports nothing when the answer cannot be read, and dedupes the PermissionRequest twin", async () => {
    const t = setup();
    t.fire("PreToolUse", ask);
    t.fire("PermissionRequest", ask);
    t.fire("PostToolUse", { ...ask, tool_response: { weird: 1 } });
    await t.d.idle();
    expect(t.decides).toHaveLength(1);
    expect(t.reports).toHaveLength(0);
  });

  it("skips multi-select and single-option questions", async () => {
    const t = setup();
    t.fire("PreToolUse", { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "q", multiSelect: true, options: [{ label: "a" }, { label: "b" }] }, { question: "q2", options: [{ label: "only" }] }] } });
    await t.d.idle();
    expect(t.decides).toHaveLength(0);
  });

  it("an interrupted ask is rejected", async () => {
    const t = setup();
    t.fire("PreToolUse", ask);
    t.fire("PostToolUseFailure", { ...ask, is_interrupt: true });
    await t.d.idle();
    expect(t.reports[0]).toMatchObject({ outcome: "rejected" });
  });
});

describe("dogfood: Stop events", () => {
  const edit = { tool_name: "Edit", tool_input: { file_path: `${CWD}/src/a.ts`, old_string: "SECRET_OLD", new_string: "SECRET_NEW" } };

  it("a Stop ending in a question: affirmative reply = accepted", async () => {
    const t = setup();
    t.fire("Stop", { last_assistant_message: "Should I also update the docs?" });
    t.fire("UserPromptSubmit", { prompt: "yes please" });
    await t.d.idle();
    expect(t.decides[0]!.questions.proceed).toMatchObject({ type: "noul" });
    expect(t.reports).toEqual([{ decision_id: "dec_1", outcome: "accepted", finals: { proceed: true }, signal: "implicit" }]);
  });

  it("a Stop ending in a question: redirect = edited, refusal = rejected", async () => {
    const a = setup();
    a.fire("Stop", { last_assistant_message: "Want me to refactor?" });
    a.fire("UserPromptSubmit", { prompt: "actually just fix the typo in the readme" });
    await a.d.idle();
    expect(a.reports[0]).toMatchObject({ outcome: "edited", finals: { proceed: false } });
    const b = setup();
    b.fire("Stop", { last_assistant_message: "Want me to refactor?" });
    b.fire("UserPromptSubmit", { prompt: "no" });
    await b.d.idle();
    expect(b.reports[0]).toMatchObject({ outcome: "rejected" });
  });

  it("a done-claim after changes: accepted unless the next message objects", async () => {
    const a = setup();
    a.fire("PostToolUse", edit);
    a.fire("Stop", { last_assistant_message: "Done. I updated a.ts." });
    a.fire("UserPromptSubmit", { prompt: "great, now add tests for the parser" });
    await a.d.idle();
    expect(a.decides[0]!.questions.done).toEqual({ type: "noul", instructions: "Would she accept this as done?" });
    expect(a.decides[0]!.state).toMatchObject({ event: "done_claim", files_changed: 1, edit_calls: 1 });
    expect(a.reports[0]).toMatchObject({ outcome: "accepted", finals: { done: true } });

    const b = setup();
    b.fire("PostToolUse", edit);
    b.fire("Stop", { last_assistant_message: "Done." });
    b.fire("UserPromptSubmit", { prompt: "that's wrong, it's still broken" });
    await b.d.idle();
    expect(b.reports[0]).toMatchObject({ outcome: "rejected", finals: { done: false } });
  });

  it("no decision for a Stop without changes or question, or a continuation stop", async () => {
    const t = setup();
    t.fire("Stop", { last_assistant_message: "Here is the explanation." });
    t.fire("PostToolUse", edit);
    t.fire("Stop", { last_assistant_message: "Done.", stop_hook_active: true });
    await t.d.idle();
    expect(t.decides).toHaveLength(0);
  });

  it("a new prompt resets the changes counter", async () => {
    const t = setup();
    t.fire("PostToolUse", edit);
    t.fire("UserPromptSubmit", { prompt: "next task" });
    t.fire("Stop", { last_assistant_message: "Explained." });
    await t.d.idle();
    expect(t.decides).toHaveLength(0);
  });
});

describe("dogfood: privacy and fail-open", () => {
  it("sends no prompt text, assistant text, file contents, repo name or raw paths", async () => {
    const t = setup();
    const edit = { tool_name: "Edit", tool_input: { file_path: `${CWD}/src/a.ts`, old_string: "SECRET_OLD", new_string: "SECRET_NEW" } };
    t.fire("PermissionRequest", { tool_name: "Write", tool_input: { file_path: `${CWD}/src/b.ts`, content: "SECRET_CONTENT" } });
    t.fire("PostToolUse", edit);
    t.fire("Stop", { last_assistant_message: "ASSISTANT_TEXT done" });
    t.fire("UserPromptSubmit", { prompt: "PROMPT_TEXT is wrong" });
    await t.d.idle();
    const wire = JSON.stringify([t.decides, t.reports]);
    for (const leak of ["SECRET_", "ASSISTANT_TEXT", "PROMPT_TEXT", "secret-project-name", "/Users/someone"]) expect(wire).not.toContain(leak);
    expect(t.decides.every((r) => r.shadow === true && r.domain === "coding" && r.context === undefined)).toBe(true);
  });

  it("observe never throws or blocks when the API hangs", () => {
    const t = setup(mock({ hang: true }));
    const t0 = Date.now();
    t.fire("PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls" } });
    t.fire("UserPromptSubmit", { prompt: "x" });
    expect(Date.now() - t0).toBeLessThan(50);
  });

  it("fails open when decide errors: no reports, no throw, circuit breaker opens", async () => {
    let now = 1_000_000;
    const t = setup(mock({ failDecide: true }), { now: () => now });
    for (let i = 0; i < 6; i++) {
      t.fire("PermissionRequest", { tool_name: "Bash", tool_input: { command: `ls ${i}` } });
      await t.d.idle();
    }
    expect(t.reports).toHaveLength(0);
    expect(t.d.stats.decides).toBe(3); // breaker opened after 3 straight failures
    expect(t.d.stats.skippedByBreaker).toBe(3);
    now += 61_000;
    t.fire("PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls again" } });
    expect(t.d.stats.decides).toBe(4);
    await t.d.idle();
  });

  it("drops pending decisions older than the TTL without labelling them", async () => {
    let now = 0;
    const t = setup(mock(), { now: () => now });
    t.fire("PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls" } });
    now += 31 * 60_000;
    t.fire("UserPromptSubmit", { prompt: "hi" });
    await t.d.idle();
    expect(t.reports).toHaveLength(0);
  });

  it("ignores non-claude agents and malformed payloads", () => {
    const t = setup();
    t.d.observe({ id: "1", agent: "cursor", kind: "permission_request", sessionId: "s", timestamp: "", cwd: "" }, {});
    t.d.observe(undefined as never, undefined);
    expect(t.decides).toHaveLength(0);
  });
});

describe("dogfood: daemon wiring", () => {
  it("handleEvent returns the same response with dogfooding on, and survives a throwing tracker", async () => {
    const payload = { session_id: SID, cwd: CWD, hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" } };
    const req = { agent: "claude_code" as const, nativeEvent: "PermissionRequest", payload };
    const base = await handleEvent(req);
    const t = setup(mock({ hang: true }));
    const t0 = Date.now();
    expect(await handleEvent(req, undefined, { dogfood: t.d })).toEqual(base);
    expect(Date.now() - t0).toBeLessThan(500);
    expect(t.decides).toHaveLength(1);
    const boom = { observe: () => { throw new Error("x"); } } as unknown as Dogfood;
    expect(await handleEvent(req, undefined, { dogfood: boom })).toEqual(base);
  });
});
