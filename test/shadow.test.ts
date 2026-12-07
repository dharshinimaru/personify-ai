import { describe, it, expect } from "vitest";
import { openStore } from "../src/daemon/store.js";
import { labelNextMessage, labelSession, recordShadow, scoreShadow, shadowId } from "../src/engine/shadow.js";
import { taskIdFor } from "../src/engine/taskGoal.js";
import type { LlmClient } from "../src/engine/llm.js";
import { ev } from "./helpers/engineFixtures.js";

const feats = { activeRules: 2, hasGoal: true };
const llm = (p: number): LlmClient => ({ complete: async () => JSON.stringify({ p_object: p, ruleIds: [], rationale: "r", objection: "o" }) });
const bash = (command: string) => ev("pre_tool", { tool: { name: "Bash", input: { command } } });

describe("labelNextMessage", () => {
  it("maps next messages to accept / reject / noise", () => {
    expect(labelNextMessage("no, don't do that")).toBe("reject");
    expect(labelNextMessage("wait, revert that")).toBe("reject");
    expect(labelNextMessage("looks good")).toBe("accept");
    expect(labelNextMessage("yes")).toBe("accept");
    expect(labelNextMessage("now add a settings page for the app with dark mode support")).toBe("noise");
    expect(labelNextMessage("")).toBe("noise");
    expect(labelNextMessage(undefined)).toBe("noise");
  });
});

describe("shadow records", () => {
  it("records a pre_tool with features and no raw text", () => {
    const store = openStore(":memory:");
    const e = bash("npm test -- --token=sk-abcdefgh12345678");
    const d = recordShadow(store, e, feats);
    const got = store.getDecision(shadowId(e.id))!;
    expect(got).toEqual(d);
    expect(got.chosenBy).toBe("model_shadow");
    expect(got.taskId).toBe(taskIdFor("s1"));
    expect(got.options).toEqual(expect.arrayContaining(["kind=pre_tool", "tool=Bash", "readonly=0", "red_line=none", "scored=0", "rules=2", "goal=1"]));
    expect(JSON.stringify(got)).not.toContain("sk-abcdefgh");
    expect(got.chosen).toBeUndefined();
  });

  it("scores a pre_tool with the objection detector", async () => {
    const store = openStore(":memory:");
    const e = bash("npm test");
    recordShadow(store, e, feats);
    await scoreShadow({ store, llm: llm(0.8) }, e, feats);
    const got = store.getDecision(shadowId(e.id))!;
    expect(got.prediction).toMatchObject({ choice: "reject", rawConfidence: 0.8 });
    expect(got.options).toContain("scored=1");
    expect(got.options).toContain("via=objection");
  });

  it("scores a stop with the done-check detector, using type done_ness", async () => {
    const store = openStore(":memory:");
    const e = ev("stop");
    const f = { ...feats, stopHookActive: false, blocked: true };
    recordShadow(store, e, f);
    await scoreShadow({ store, llm: llm(0.2) }, e, f, "all done");
    const got = store.getDecision(shadowId(e.id))!;
    expect(got.type).toBe("done_ness");
    expect(got.prediction).toMatchObject({ choice: "accept", rawConfidence: 0.2 });
    expect(got.options).toEqual(expect.arrayContaining(["via=done_check", "blocked=1", "stop_hook_active=0"]));
  });

  it("falls back to the base rate when the model errors (never throws)", async () => {
    const store = openStore(":memory:");
    const e = bash("ls");
    recordShadow(store, e, feats);
    const bad: LlmClient = { complete: async () => { throw new Error("boom"); } };
    await expect(scoreShadow({ store, llm: bad }, e, feats)).resolves.toBeUndefined();
    expect(store.getDecision(shadowId(e.id))!.prediction).toBeUndefined(); // stays unscored
  });

  it("red-line records carry P=1 and skip the model", async () => {
    const store = openStore(":memory:");
    const e = bash("cat x");
    recordShadow(store, e, { ...feats, redLine: "ssh_dir" });
    let called = false;
    await scoreShadow({ store, llm: { complete: async () => ((called = true), "{}") } }, e, { ...feats, redLine: "ssh_dir" });
    expect(called).toBe(false);
    expect(store.getDecision(shadowId(e.id))!.prediction?.rawConfidence).toBe(1);
  });
});

describe("labelSession", () => {
  it("labels all open records, adds dist, and records correctness", async () => {
    const store = openStore(":memory:");
    const a = { ...bash("npm test"), timestamp: "2026-03-01T00:00:01.000Z" };
    const b = { ...bash("npm run build"), timestamp: "2026-03-01T00:00:02.000Z" };
    recordShadow(store, a, feats);
    recordShadow(store, b, feats);
    await scoreShadow({ store, llm: llm(0.9) }, a, feats);
    expect(labelSession(store, "s1", "no, stop doing that")).toBe(2);
    const ga = store.getDecision(shadowId(a.id))!;
    const gb = store.getDecision(shadowId(b.id))!;
    expect(ga.chosen).toBe("reject");
    expect(ga.signal).toBe("correction");
    expect(ga.correct).toBe(true);
    expect(ga.options).toContain("dist=1");
    expect(gb.options).toContain("dist=0");
    expect(gb.correct).toBeUndefined(); // never scored
    // already-labeled records are not relabeled
    expect(labelSession(store, "s1", "looks good")).toBe(0);
  });

  it("keeps dist and label when scoring finishes after the label", async () => {
    const store = openStore(":memory:");
    const a = bash("npm test");
    recordShadow(store, a, feats);
    labelSession(store, "s1", "looks good");
    await scoreShadow({ store, llm: llm(0.1) }, a, feats);
    const got = store.getDecision(shadowId(a.id))!;
    expect(got.chosen).toBe("accept");
    expect(got.options).toContain("dist=0");
    expect(got.correct).toBe(true);
  });

  it("noise stays pending and has no signal", () => {
    const store = openStore(":memory:");
    const a = bash("ls");
    recordShadow(store, a, feats);
    labelSession(store, "s1", "ok now build a whole new settings page with a dark theme");
    const got = store.getDecision(shadowId(a.id))!;
    expect(got.chosen).toBe("noise");
    expect(got.signal).toBeUndefined();
    expect(got.outcome.status).toBe("pending");
  });

  it("only touches this session's shadow records", () => {
    const store = openStore(":memory:");
    recordShadow(store, bash("ls"), feats);
    recordShadow(store, { ...bash("ls"), sessionId: "other" }, feats);
    expect(labelSession(store, "s1", "no")).toBe(1);
  });
});
