import { afterEach, describe, expect, it } from "vitest";
import { autoCommand, autoStatusLines } from "../../src/cli/auto.js";
import { replayBehaviours } from "../../src/cli/replayBehaviours.js";
import { bootstrapDiff } from "../../src/cli/replayCompare.js";
import { metricsFor } from "../../src/cli/replayMetrics.js";
import { statusLines } from "../../src/cli/status.js";
import { openStore } from "../../src/daemon/store.js";
import { behaviourMode } from "../../src/engine/behaviour/ledger.js";
import type { Episode, SessionHistory } from "../../src/ingest/episodes.js";
import type { BehaviourRecord } from "../../src/shared/schema.js";
import { tempHome } from "../cli/helpers.js";
import { broken, chooser, objector } from "./helpers.js";

let t: ReturnType<typeof tempHome> | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
});

const at = (i: number): string => `2026-03-01T10:${String(i).padStart(2, "0")}:00.000Z`;
const turn = (i: number, over: Partial<Episode> = {}): Episode => ({
  sessionId: "s1",
  repo: "app",
  cwd: "/work/app",
  start: at(i),
  goal: "add the page",
  redirections: [],
  actions: [{ id: `t${i}`, name: "Edit", input: { file_path: `/work/app/src/page${i}.ts`, old_string: "a", new_string: "b" } }],
  asks: [],
  finalText: "Done.",
  next: i % 2 ? "no, that's wrong, it still fails" : "great, thanks",
  ...over,
});
const history = (episodes: Episode[]): SessionHistory[] => [{ sessionId: "s1", repo: "app", episodes, userTimes: [], modes: [], userEditedAfterAgent: [] }];

describe("replay metrics", () => {
  it("reports acts, precision, abstains, caught, Brier and ECE", () => {
    const m = metricsFor("done_ness", "done", [
      { p: 0.95, threshold: 0.9, y: true },
      { p: 0.95, threshold: 0.9, y: false },
      { p: 0.1, threshold: 0.9, y: true },
      { threshold: 0.9, y: false },
    ]);
    expect(m).toMatchObject({ labelled: 4, acts: 2, precision: 0.5, abstains: 2, caught: 1, objections: 2 });
    expect(m.brier).toBeCloseTo((0.0025 + 0.9025 + 0.81) / 3, 5);
    expect(m.ece).not.toBeNull();
  });

  it("replays done, objection and question turns from the newest 30%", async () => {
    const ask = { input: { questions: [{ question: "Where should the helper go?", options: [{ label: "src/util" }, { label: "src/lib" }] }] }, answers: [{ q: "Where should the helper go?", a: "src/util" }] };
    const episodes = Array.from({ length: 20 }, (_, i) => turn(i, i >= 17 ? { asks: [ask] } : {}));
    const store = openStore(":memory:");
    const r = await replayBehaviours({ history: history(episodes), store, llm: objector(0.99), scoring: chooser(0), limit: 100 });
    const by = Object.fromEntries(r.metrics.map((m) => [m.name, m]));
    expect(by["done_ness"]).toMatchObject({ labelled: 6, objections: 3 });
    expect(by["objection:scope"] ?? by["objection:file_placement"]).toBeDefined();
    expect(by["question:file_placement"]).toMatchObject({ labelled: 3, top1: 1 });
    expect(r.records.every((x) => x.source === "replay" && !x.live)).toBe(true);
    expect(store.listBehaviour()).toHaveLength(0);
    store.close();
  });

  it("skips what a broken model cannot score instead of failing", async () => {
    const store = openStore(":memory:");
    const r = await replayBehaviours({ history: history(Array.from({ length: 10 }, (_, i) => turn(i))), store, llm: broken, scoring: chooser(0), limit: 100 });
    expect(r.metrics).toHaveLength(0);
    expect(r.failed).toBeGreaterThan(0);
    store.close();
  });

  it("keeps the default engine unless the interval excludes 0", () => {
    const same = bootstrapDiff([0.1, 0.4, 0.2], [0.1, 0.4, 0.2]);
    expect(same.low).toBe(0);
    const better = bootstrapDiff(Array(40).fill(0.4), Array(40).fill(0.1));
    expect(better.low).toBeGreaterThan(0);
  });
});

describe("turning a behaviour on", () => {
  const rec = (i: number): BehaviourRecord => ({
    id: `r${i}`,
    behaviour: "question",
    category: "file_placement",
    repo: "app",
    sessionId: "s",
    ts: at(i % 60),
    outcome: "accepted",
    raw: 0.99,
    p: 0.99,
    threshold: 0.9,
    live: false,
    ...(i >= 60 ? { mode: "default" } : { source: "replay" as const }),
  });

  const seeded = (n: number) => {
    t = tempHome();
    const store = openStore(t.env.dbPath);
    for (let i = 0; i < n; i++) store.upsertBehaviour(rec(i));
    store.close();
    return t.env;
  };

  it("is refused until READY, with what is missing", () => {
    const env = seeded(5);
    const r = autoCommand(["on", "question:file_placement"], env);
    expect(r.code).toBe(1);
    expect(r.lines.join()).toMatch(/Not ready.*labelled cases/);
  });

  it("switches on once READY, everywhere or in one repo, and off again", async () => {
    const env = seeded(75);
    expect(autoStatusLines(env).join("\n")).toContain("READY: `personify auto on question:file_placement`");
    expect((await statusLines(env)).join("\n")).toMatch(/Brier 0\.000, ECE 0\.010/);
    expect(autoCommand(["on", "question:file_placement", "--repo", "other"], env).code).toBe(1);
    expect(autoCommand(["on", "question:file_placement", "--repo", "app"], env).code).toBe(0);
    let store = openStore(env.dbPath);
    expect(behaviourMode(store, "question:file_placement", "app")).toBe("auto");
    expect(behaviourMode(store, "question:file_placement", "elsewhere")).toBe("shadow");
    store.close();
    expect(autoCommand(["off", "--all"], env).lines.join()).toContain("answering: file placement");
    store = openStore(env.dbPath);
    expect(behaviourMode(store, "question:file_placement", "app")).toBe("shadow");
    store.close();
  });

  it("done_ness means the done check, not the finishing-command prompts", () => {
    const env = seeded(0);
    expect(autoCommand(["on", "done_ness"], env).lines[0]).toMatch(/done check/);
    expect(autoCommand(["on", "done_prompts"], env).lines[0]).toMatch(/commands about finishing/);
  });
});
