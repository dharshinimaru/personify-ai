/** "Why?" is asked rarely, kept on the record, and learned from. */
import { afterEach, describe, expect, it } from "vitest";
import { mayAskWhy } from "../../src/cli/index.js";
import { scriptedPrompter } from "../../src/cli/io.js";
import { openStore, type Store } from "../../src/daemon/store.js";
import { askPendingWhy, noteCorrection, pendingQuestion, setPending, whyAsker } from "../../src/persona/reason.js";
import { reviewSession } from "../../src/ui/review.js";
import { consult } from "../../src/v3/consult.js";
import type { V3Record } from "../../src/v3/record.js";
import { tempHome } from "../cli/helpers.js";

let t: ReturnType<typeof tempHome>;
let store: Store;
afterEach(() => {
  store?.close();
  t?.cleanup();
});

const NOW = new Date("2026-06-10T09:00:00.000Z");
const rec = (id: string, over: Partial<V3Record> = {}): V3Record => ({
  id,
  kind: "git",
  repo: "app",
  sessionId: "s1",
  ts: new Date(NOW.getTime() - 60_000).toISOString(),
  context: "ran: git push --force",
  features: {},
  options: ["proceed", "check"],
  source: "live",
  weight: 2,
  outcome: "ask",
  event: "pre_tool",
  worth: true,
  pCheck: 0.6,
  confidence: 0.6,
  unsure: true,
  ...over,
});
const open = (): void => {
  t = tempHome();
  store = openStore(t.env.dbPath);
};

describe("how often", () => {
  it("every wrong answer, one card in eight, three a sitting", () => {
    open();
    const ask = whyAsker(store);
    const right = Array.from({ length: 16 }, () => ask(false));
    expect(right.flatMap((x, i) => (x ? [i + 1] : []))).toEqual([8, 16]);
    expect([ask(true), ask(true)]).toEqual([true, false]);
    expect(whyAsker(store)(true)).toBe(true);
  });
});

describe("on a review card", () => {
  it("asks after n, keeps the words, and offers a rule the third time", async () => {
    open();
    for (const i of [1, 2, 3]) store.upsertV3(rec(`r${i}`, { context: `ran: git push --force b${i}` }));
    const why = "history is shared when others have pulled";
    const io = scriptedPrompter(["n", "2", why, "n", "2", why, "n", "2", why, "y"]);
    await reviewSession(store, io, { now: NOW, dir: t.env.personifyDir });
    const out = io.out.join("\n");
    expect(out.match(/Why\? \(a few words, Enter to skip\)/g)).toHaveLength(3);
    expect(store.getV3("r1")).toMatchObject({ why, verdict: "wrong" });
    expect(out).toContain("Make it a rule");
    expect(store.listRules().filter((r) => r.active && r.confirmedByUser)).toHaveLength(1);
  });

  it("a reason that names a condition becomes one", async () => {
    open();
    store.upsertV3(rec("r1"));
    await reviewSession(store, scriptedPrompter(["n", "1", "fine if it's a prototype"]), { now: NOW, dir: t.env.personifyDir });
    expect(store.getV3("r1")).toMatchObject({ condition: { features: ["stage"], from: "reason" } });
  });

  it("Enter skips", async () => {
    open();
    store.upsertV3(rec("r1"));
    await reviewSession(store, scriptedPrompter(["n", "1", ""]), { now: NOW, dir: t.env.personifyDir });
    expect(store.getV3("r1")!.why).toBeUndefined();
  });
});

describe("the follow-up", () => {
  it("after 'do it anyway', the next command asks once, at most once a day", async () => {
    open();
    store.upsertV3(rec("held", { outcome: "hold", pCheck: undefined, reason: "red line: force push" }));
    const event = { id: "p1", agent: "claude_code" as const, kind: "prompt_submit" as const, sessionId: "s1", timestamp: NOW.toISOString(), cwd: t.home };
    await consult({ store }, { event, raw: { prompt: "do it anyway" }, info: {}, existing: { action: "allow" } });
    expect(mayAskWhy("log", t.env, false)).toBe(false);
    expect(pendingQuestion(store, NOW)?.text).toBe('Last time you let "git push --force" through. Why? (Enter to skip)');
    expect(mayAskWhy("mcp", t.env, true)).toBe(false);

    const io = scriptedPrompter(["it's my own branch"]);
    expect(await askPendingWhy(io, store, NOW)).toBe(true);
    expect(store.getV3("held")!.why).toBe("it's my own branch");
    store.upsertV3(rec("held2", { outcome: "hold" }));
    setPending(store, { id: "held2", at: NOW.toISOString(), how: "override" });
    expect(pendingQuestion(store, new Date(NOW.getTime() + 3_600_000))).toBeUndefined();
    expect(pendingQuestion(store, new Date(NOW.getTime() + 25 * 3_600_000))).toBeDefined();
  });

  it("after a correction right after it stepped in, not after one it only watched", () => {
    open();
    store.upsertV3(rec("watched", { shadow: true }));
    noteCorrection(store, "s1", "no, don't do that", NOW.toISOString());
    expect(pendingQuestion(store, NOW)).toBeUndefined();
    store.upsertV3(rec("stepped", { outcome: "steer" }));
    noteCorrection(store, "s1", "no, don't do that", NOW.toISOString());
    expect(pendingQuestion(store, NOW)?.text).toContain("after Personify stepped in on");
  });

  it("closed input leaves it for later", async () => {
    open();
    store.upsertV3(rec("held", { outcome: "hold" }));
    setPending(store, { id: "held", at: NOW.toISOString(), how: "override" });
    expect(await askPendingWhy(scriptedPrompter([]), store, NOW)).toBe(false);
    expect(pendingQuestion(store, NOW)).toBeDefined();
  });
});
