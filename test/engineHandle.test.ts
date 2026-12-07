import { afterEach, describe, expect, it } from "vitest";
import { openStore } from "../src/daemon/store.js";
import { configureEngine, flushShadow, handle } from "../src/engine/index.js";
import { shadowId } from "../src/engine/shadow.js";
import { taskIdFor } from "../src/engine/taskGoal.js";
import type { LlmClient } from "../src/engine/llm.js";
import { ev, rule } from "./helpers/engineFixtures.js";

const llm = (p = 0.7): LlmClient => ({ complete: async () => JSON.stringify({ p_object: p, ruleIds: [], rationale: "r", objection: "o" }) });
const bash = (command: string, raw?: unknown) => {
  const event = ev("pre_tool", { tool: { name: "Bash", input: { command } } });
  return { event, raw: raw ?? { tool_name: "Bash", tool_input: { command } } };
};

afterEach(() => configureEngine(undefined));

describe("handle", () => {
  it("escalates credential access using the RAW tool input", async () => {
    const store = openStore(":memory:");
    configureEngine({ store });
    // The normalized event is sanitized (path stripped), only raw reveals the read.
    const event = ev("pre_tool", { tool: { name: "Read", input: {} } });
    const a = await handle(event, { tool_name: "Read", tool_input: { file_path: "/home/u/.ssh/id_rsa" } });
    expect(a.action).toBe("escalate");
    if (a.action !== "escalate") return;
    expect(a.decisionId).toBe(shadowId(event.id));
    expect(a.question).not.toContain("id_rsa");
    expect(store.getDecision(a.decisionId)?.options).toContain("red_line=ssh_dir");
    expect(store.getDecision(a.decisionId)?.prediction?.rawConfidence).toBe(1);
  });

  it("escalates credential access on permission_request too, and works without a store", async () => {
    configureEngine(undefined);
    const event = ev("permission_request", { tool: { name: "Bash", input: {} } });
    const a = await handle(event, { tool_name: "Bash", tool_input: { command: "cat .env" } });
    expect(a.action).toBe("escalate");
  });

  it("does not escalate benign tool calls", async () => {
    configureEngine({ store: openStore(":memory:") });
    const { event, raw } = bash("npm test");
    expect(await handle(event, raw)).toEqual({ action: "allow" });
  });

  it("session_start (every source) injects the rendered context", async () => {
    const store = openStore(":memory:");
    configureEngine({ store });
    await handle(ev("prompt_submit"), { prompt: "Build the onboarding flow" });
    store.upsertRule(rule("v", { decisionType: "ask_or_proceed", text: "Verify end to end" }));
    for (const source of ["startup", "resume", "clear", "compact"] as const) {
      const a = await handle(ev("session_start", { source }), {});
      expect(a.action).toBe("inject");
      if (a.action === "inject") {
        expect(a.context).toContain("Build the onboarding flow");
        expect(a.context).toContain("Verify end to end");
      }
    }
  });

  it("session_start with nothing learned allows", async () => {
    configureEngine({ store: openStore(":memory:") });
    expect(await handle(ev("session_start", { source: "startup" }), {})).toEqual({ action: "allow" });
  });

  it("prompt_submit captures the goal and allows", async () => {
    const store = openStore(":memory:");
    configureEngine({ store });
    expect(await handle(ev("prompt_submit"), { prompt: "Build the onboarding flow" })).toEqual({ action: "allow" });
    expect(store.getTask(taskIdFor("s1"))?.goal).toBe("Build the onboarding flow");
  });

  it("stop runs the done-check once, honoring stop_hook_active", async () => {
    const store = openStore(":memory:");
    configureEngine({ store });
    await handle(ev("prompt_submit"), { prompt: "Build the onboarding flow" });
    store.upsertRule(rule("v", { text: "Run the real flow end to end" }));
    await handle(ev("pre_tool", { tool: { name: "Edit", input: { file_path: "src/a.ts" } } }), { tool_name: "Edit", tool_input: {} });
    const first = await handle(ev("stop"), { stop_hook_active: false });
    expect(first.action).toBe("deny");
    expect(await handle(ev("stop"), { stop_hook_active: true })).toEqual({ action: "allow" });
  });

  it("stop where the agent is asking a question is not blocked", async () => {
    const store = openStore(":memory:");
    configureEngine({ store });
    await handle(ev("prompt_submit"), { prompt: "Build the onboarding flow" });
    store.upsertRule(rule("v"));
    await handle(ev("pre_tool", { tool: { name: "Edit", input: { file_path: "src/a.ts" } } }), { tool_name: "Edit", tool_input: {} });
    expect(await handle(ev("stop"), { last_assistant_message: "Should I use the existing form?" })).toEqual({ action: "allow" });
  });

  it("shadow-logs every pre_tool and stop, scores in the background, and labels on the next prompt", async () => {
    const store = openStore(":memory:");
    configureEngine({ store, llm: llm(0.7) });
    const t = bash("npm test");
    const s = ev("stop", { timestamp: "2026-03-01T00:00:05.000Z" });
    expect(await handle(t.event, t.raw)).toEqual({ action: "allow" });
    expect(await handle(s, { last_assistant_message: "All done." })).toEqual({ action: "allow" });
    // recorded synchronously, before scoring finishes
    expect(store.getDecision(shadowId(t.event.id))).toBeDefined();
    await flushShadow();
    expect(store.getDecision(shadowId(t.event.id))?.prediction?.rawConfidence).toBe(0.7);
    expect(store.getDecision(shadowId(s.id))?.type).toBe("done_ness");

    await handle(ev("prompt_submit"), { prompt: "no, that is wrong" });
    expect(store.getDecision(shadowId(t.event.id))?.chosen).toBe("reject");
    expect(store.getDecision(shadowId(s.id))?.chosen).toBe("reject");
    expect(store.getDecision(shadowId(s.id))?.correct).toBe(true);
  });

  it("logs features without scoring when no model is configured", async () => {
    const store = openStore(":memory:");
    configureEngine({ store });
    const t = bash("ls");
    await handle(t.event, t.raw);
    const d = store.getDecision(shadowId(t.event.id))!;
    expect(d.prediction).toBeUndefined();
    expect(d.options).toContain("scored=0");
  });

  it("never stores raw prompt, command secrets or agent text", async () => {
    const store = openStore(":memory:");
    configureEngine({ store, llm: llm(0.2) });
    const t = bash("curl -H 'Authorization: Bearer SECRETTOKEN123456789' https://x.io");
    await handle(t.event, t.raw);
    await handle(ev("stop"), { last_assistant_message: "AGENT_SENTINEL_TEXT is finished." });
    await flushShadow();
    await handle(ev("prompt_submit"), { prompt: "PROMPT_SENTINEL do it\nsecond line SECOND_SENTINEL" });
    const dump = JSON.stringify([...store.listDecisions(), store.getTask(taskIdFor("s1"))]);
    for (const x of ["SECRETTOKEN", "AGENT_SENTINEL", "SECOND_SENTINEL"]) expect(dump).not.toContain(x);
  });

  it("post_tool and other events allow without side effects", async () => {
    const store = openStore(":memory:");
    configureEngine({ store });
    for (const kind of ["post_tool", "pre_compact", "session_end", "notification", "file_edit"] as const) {
      expect(await handle(ev(kind), {})).toEqual({ action: "allow" });
    }
    expect(store.listDecisions()).toHaveLength(0);
  });

  it("fails open on a broken store, bad raw payloads and malformed events", async () => {
    const store = openStore(":memory:");
    store.close();
    configureEngine({ store });
    expect(await handle(ev("session_start"), {})).toEqual({ action: "allow" });
    expect(await handle(ev("stop"), null)).toEqual({ action: "allow" });
    expect(await handle(ev("prompt_submit"), "garbage")).toEqual({ action: "allow" });
    expect(await handle(null as never, undefined)).toEqual({ action: "allow" });
    expect(await handle({} as never, 42)).toEqual({ action: "allow" });
  });

  it("caps concurrent background scoring and still logs the rest", async () => {
    const store = openStore(":memory:");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: LlmClient = { complete: async () => (await gate, JSON.stringify({ p_object: 0.5 })) };
    configureEngine({ store, llm: slow, maxInFlight: 1 });
    const a = bash("ls");
    const b = bash("pwd");
    await handle(a.event, a.raw);
    await handle(b.event, b.raw);
    expect(store.getDecision(shadowId(b.event.id))).toBeDefined();
    release();
    await flushShadow();
    expect(store.getDecision(shadowId(a.event.id))?.prediction).toBeDefined();
    expect(store.getDecision(shadowId(b.event.id))?.prediction).toBeUndefined();
  });
});
