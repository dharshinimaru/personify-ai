import { afterEach, describe, expect, it } from "vitest";
import { logCommand, whyCommand } from "../../src/cli/v3Cmds.js";
import { scriptedPrompter } from "../../src/cli/io.js";
import { reviewSession } from "../../src/ui/review.js";
import type { Store } from "../../src/daemon/store.js";
import { tempHome } from "../cli/helpers.js";
import { setUp } from "./seed.js";
import { call, day, NOW } from "./seedDay.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

function seeded(): Store {
  t = tempHome();
  const store = setUp(t.env);
  // A past to learn from.
  for (let i = 0; i < 3; i++) store.upsertV3(call({ id: `past${i}`, kind: "scope", ts: new Date(2026, 0, 10 + i, 11, 0).toISOString(), context: `edited: src/old${i}.ts`, choice: "check", source: "history", outcome: undefined, pCheck: undefined }));
  day(store);
  return store;
}
const fits = (out: string): void => {
  for (const l of out.split("\n")) expect(l.length, l).toBeLessThanOrEqual(80);
};

describe("personify log and why", () => {
  it("log: one entry per call, with why and how to say it was wrong", () => {
    seeded().close();
    const out = logCommand([], t.env, NOW).lines.join("\n");
    fits(out);
    expect(out).toContain("would have steered");
    expect(out).toContain("✓ matched");
    expect(out).toContain("✗ differed");
    expect(out).toContain("red line: force push");
    expect(out).toMatch(/→ wrong\? personify review \d+/);
    expect(out).toMatchSnapshot();
    // Numbers stay the same the next time.
    expect(logCommand([], t.env, NOW).lines.join("\n")).toBe(out);
  });

  it("why: the full reason and the calls it learned from", () => {
    seeded().close();
    const log = logCommand([], t.env, NOW).lines;
    const n = /^\s*(\d+)\s.*would have steered/.exec(log.find((l) => l.includes("would have steered"))!)![1]!;
    const out = whyCommand([n], t.env, NOW).lines.join("\n");
    fits(out);
    expect(out).toContain("Learned from calls like these:");
    expect(out).toContain(`Teach it: personify review ${n}`);
    expect(out).toMatchSnapshot();
    expect(whyCommand(["999"], t.env, NOW)).toEqual({ code: 1, lines: ["There is no #999. See the numbers with: personify log"] });
    expect(whyCommand([], t.env, NOW).code).toBe(1);
  });
});

describe("personify review", () => {
  it("quick cards: each answer saves at once and says what changed", async () => {
    const store = seeded();
    const io = scriptedPrompter(["huh", "y", "n", "2", "", "q"]);
    expect(await reviewSession(store, io, { now: NOW, dir: t.env.personifyDir })).toBe(2);
    const out = io.out.join("\n");
    fits(out);
    expect(out).toContain("3 to check (y = right · n = wrong · d = it depends · s = skip · q = quit)");
    expect(out).toContain("Type y, n, d, s or q.");
    expect(out).toContain("What would you have wanted?  1 let it through  2 ask me  3 type your own");
    expect(out).toMatch(/Saved\. (Scope|Done check): /);
    expect(out).toMatchSnapshot();
    store.close();
  });

  it("one by number, and nothing to teach about your own red line", async () => {
    const store = seeded();
    logCommand([], t.env, NOW);
    const held = store.getV3("v3:held")!;
    const io = scriptedPrompter([]);
    await reviewSession(store, io, { only: held.n!, now: NOW });
    expect(io.out.join("\n")).toContain("was your own red line");
    store.close();
  });
});
