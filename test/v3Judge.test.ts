import { describe, expect, it } from "vitest";
import { JUDGE_TOOL } from "../src/mcp/server.js";
import { judge, type JudgeDeps } from "../src/mcp/judge.js";
import { openStore } from "../src/daemon/store.js";
import { DECISION_KINDS } from "../src/v3/taxonomy.js";
import type { V3Record } from "../src/v3/record.js";

const rec = (i: number, kind: V3Record["kind"], choice: string, context: string): V3Record => ({ id: `r${kind}${i}`, kind, ts: new Date(Date.now() - (50 - i) * 60_000).toISOString(), context, features: {}, options: ["proceed", "check"], choice, source: "history", weight: 1 });
const deps = (store = openStore(":memory:")): JudgeDeps => ({ store, dir: "/nonexistent", llm: { complete: async () => "" }, scoring: { version: "t", score: async () => ({}) as never }, agent: "claude_code", cwd: "/tmp" });

describe("judge: every decision kind", () => {
  it("lists all 13 kinds in its schema", () => {
    expect(JUDGE_TOOL.inputSchema.properties.kind.enum).toEqual([...DECISION_KINDS]);
  });
  it.each([...DECISION_KINDS])("answers %s, and asks when it knows nothing", async (kind) => {
    const r = await judge(deps(), { kind, situation: "pick the second option" });
    expect(r.verdict).toBe("ask");
    expect(r.confidence).toBeNull();
  });
  it("holds when they have pushed back on choices like this", async () => {
    const store = openStore(":memory:");
    for (let i = 0; i < 40; i++) store.upsertV3(rec(i, "naming", "check", "rename the helper module"));
    expect((await judge(deps(store), { kind: "naming", situation: "rename the helper module" })).verdict).toBe("hold");
  });
  it("takes old names, and never says act without trust", async () => {
    const store = openStore(":memory:");
    for (let i = 0; i < 40; i++) store.upsertV3(rec(i, "dependency", "proceed", "add a small library"));
    expect((await judge(deps(store), { kind: "library_choice", situation: "add a small library" })).verdict).toBe("ask");
  });
  it("rejects an unknown kind", async () => {
    await expect(judge(deps(), { kind: "colour", situation: "x" })).rejects.toThrow(/kinds:/);
  });
});
