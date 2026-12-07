import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendRecord, promotionStatus, readRecords, blockedOnlyByLive, type PermissionRecord } from "../src/daemon/autoAnswer.js";
import { parseAnswer, type ScoringEngine } from "../src/daemon/localScoring.js";
import { openStore } from "../src/daemon/store.js";
import { renderReplay, replayHistory, splitByTime } from "../src/cli/replay.js";
import { replayCommand } from "../src/cli/replayCmd.js";
import { makeEnv } from "../src/cli/env.js";
import type { Decision, Rule } from "../src/shared/schema.js";
import type { EngineInput, RawScore } from "../src/shared/decision.js";

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "personify-replay-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const T0 = Date.parse("2026-06-01T00:00:00Z");
function decision(i: number, over: Partial<Decision> = {}): Decision {
  return {
    id: `d${String(i).padStart(3, "0")}`,
    userId: "local",
    timestamp: new Date(T0 + i * 3_600_000).toISOString(),
    source: "history",
    type: "ask_or_proceed",
    context: { stack: [], phase: "unknown" },
    options: [],
    proposed: `Bash: ls dir${i}`,
    chosen: "accept",
    signal: "accept",
    outcome: { status: "kept" },
    ...over,
  };
}
const rule = (id: string, ids: string[]): Rule => ({
  id, text: `rule ${id}`, decisionType: "ask_or_proceed", scope: { kind: "global" }, timesSeen: ids.length, strength: "strong",
  lastSeen: new Date(T0).toISOString(), sourceDecisionIds: ids, confirmedByUser: false, active: true,
});

function seeded(n = 40) {
  const store = openStore(":memory:");
  // inserted out of order on purpose
  for (const i of Array.from({ length: n }, (_, k) => k).reverse()) store.upsertDecision(decision(i));
  return store;
}

function engine(p = 0.95) {
  const seen: { command: string; rules: string[] }[] = [];
  const e: ScoringEngine = {
    version: "local:fake",
    async score(input: EngineInput) {
      seen.push({ command: String(input.state.command), rules: (input.userState?.preferences ?? []).map((x) => x.text) });
      return Object.fromEntries(Object.keys(input.questions).map((k) => [k, { type: "noul", p } as RawScore]));
    },
  };
  return { e, seen };
}

describe("replay: the time split", () => {
  it("rules come from the oldest 70%, only the newest 30% is replayed, none earlier than a source", () => {
    const decisions = Array.from({ length: 40 }, (_, i) => decision(i));
    const { source, replay } = splitByTime([...decisions].reverse());
    expect(source).toHaveLength(28);
    expect(replay).toHaveLength(12);
    expect(source.at(-1)!.timestamp < replay[0]!.timestamp).toBe(true);
    // non-permission history is ignored
    expect(splitByTime([decision(1, { chosen: "redis", options: ["a", "b"] }), decision(2, { source: "live" })]).replay).toEqual([]);
  });

  it("uses only rules whose sources are all in the older share", async () => {
    const store = seeded();
    store.upsertRule(rule("old", ["d000", "d010"]));
    store.upsertRule(rule("mixed", ["d010", "d035"]));
    store.upsertRule(rule("new", ["d039"]));
    const { e, seen } = engine();
    const r = await replayHistory({ store, dir: tmp(), engine: e });
    expect(r.rulesUsed).toBe(1);
    expect(seen.every((s) => s.rules.join() === "rule old")).toBe(true);
    store.close();
  });
});

describe("replay: records and order", () => {
  it("replays the newest 30% in time order, labelled source replay, with real answers", async () => {
    const store = seeded();
    const dir = tmp();
    const { e, seen } = engine();
    const r = await replayHistory({ store, dir, engine: e });
    expect(r).toMatchObject({ status: "ok", found: 40, sourceCount: 28, replayed: 12, failed: 0 });
    // the older share is scored first (to calibrate), then the newest 30%, all in time order
    expect(seen.map((s) => s.command)).toEqual(Array.from({ length: 40 }, (_, k) => `ls dir${k}`));
    const recs = readRecords(dir);
    expect(recs).toHaveLength(12);
    expect(recs.every((x) => x.source === "replay" && !x.live && x.outcome === "accepted" && x.tool === "Bash")).toBe(true);
    const ts = recs.map((x) => x.ts);
    expect(ts).toEqual([...ts].sort());
    // calibration points were written in the same order, stamped with the historical times
    const pts = store.listCalibrationPoints().map((p) => p.timestamp);
    expect(pts.slice(28)).toEqual(ts);
    expect(new Date(pts[0]!).getTime()).toBe(T0);
    store.close();
  });

  it("calibration only sees earlier outcomes: older answers calibrate the first replayed prompt", async () => {
    const store = seeded();
    const dir = tmp();
    await replayHistory({ store, dir, engine: engine(0.6).e });
    const recs = readRecords(dir);
    expect(recs[0]!.p).toBeGreaterThan(0.8); // 28 earlier approvals seen, so no longer the raw 0.6
    store.close();
  });

  it("does not replay twice, and reports too little history", async () => {
    const store = seeded();
    const dir = tmp();
    await replayHistory({ store, dir, engine: engine().e });
    expect((await replayHistory({ store, dir, engine: engine().e })).status).toBe("already_replayed");
    const small = openStore(":memory:");
    small.upsertDecision(decision(1));
    expect((await replayHistory({ store: small, dir: tmp(), engine: engine().e })).status).toBe("too_few");
    store.close();
    small.close();
  });

  it("stops after repeated engine failures and still reports what it did", async () => {
    const store = seeded();
    let n = 0;
    const flaky: ScoringEngine = {
      version: "local:flaky",
      async score(input) {
        if (++n > 30) throw new Error("down");
        return Object.fromEntries(Object.keys(input.questions).map((k) => [k, { type: "noul", p: 0.9 } as RawScore]));
      },
    };
    const r = await replayHistory({ store, dir: tmp(), engine: flaky });
    expect(r).toMatchObject({ status: "engine_failed", replayed: 2, failed: 3 });
    expect(renderReplay(r).join("\n")).toMatch(/stopped answering/);
    store.close();
  });
});

describe("replay: failure reasons", () => {
  const failing = (err: Error): ScoringEngine => ({ version: "local:x", score: async () => { throw err; } });
  const reasonFor = async (err: Error): Promise<string[]> => {
    const store = seeded();
    const r = await replayHistory({ store, dir: tmp(), engine: failing(err) });
    store.close();
    expect(renderReplay(r).join("\n")).toMatch(/failed: /);
    return r.failureReasons;
  };

  it("names a timeout", async () => {
    expect(await reasonFor(new Error("local model timed out after 180s"))).toEqual(["timeout (local model timed out after 180s)"]);
    expect(await reasonFor(Object.assign(new Error("x"), { name: "TimeoutError" }))).toEqual(["timeout"]);
  });

  it("names an HTTP error", async () => {
    expect(await reasonFor(new Error("local model returned HTTP 503"))).toEqual(["HTTP error 503"]);
  });

  it("shows the first 80 characters of a reply with no JSON", async () => {
    const reply = "Okay, let me think about whether she would approve this command. ".repeat(4);
    const text = parseAnswerError(reply);
    const [why] = await reasonFor(new Error(text));
    expect(why).toMatch(/^no JSON in reply: "Okay, let me think/);
    expect(why!.length).toBeLessThan(130);
    expect(why).not.toContain(reply);
  });

  it("an empty reply is called out", async () => {
    expect(await reasonFor(new Error(parseAnswerError("")))).toEqual(["no JSON in reply: (empty reply)"]);
  });
});

describe("replay: the safety catch", () => {
  const rec = (i: number, over: Partial<PermissionRecord> = {}): PermissionRecord => ({
    ts: new Date(T0 + i * 1000).toISOString(), type: "ask_or_proceed", tool: "Bash", p: 0.95, threshold: 0.9, outcome: "accepted", live: false, ...(over.source === "replay" ? {} : { mode: "default" }), ...over,
  });
  const replayed = Array.from({ length: 60 }, (_, i) => rec(i, { source: "replay" }));

  it("replayed history alone is never READY, and says it is only the live minimum", () => {
    const s = promotionStatus(replayed, "ask_or_proceed");
    expect(s.ready).toBe(false);
    expect(s.liveShadow).toBe(0);
    expect(blockedOnlyByLive(s)).toBe(true);
  });

  it("is READY once 10 live shadow records exist and all were right", () => {
    const live = Array.from({ length: 10 }, (_, i) => rec(100 + i));
    expect(promotionStatus([...replayed, ...live.slice(0, 9)], "ask_or_proceed").ready).toBe(false);
    expect(promotionStatus([...replayed, ...live], "ask_or_proceed").ready).toBe(true);
  });

  it("live records from auto mode, bypass, dontAsk, or with no logged mode never count", () => {
    const mk = (mode: string | undefined) => Array.from({ length: 10 }, (_, i) => ({ ...rec(100 + i), mode }) as PermissionRecord);
    for (const mode of ["auto", "bypassPermissions", "dontAsk", undefined]) {
      const s = promotionStatus([...replayed, ...mk(mode)], "ask_or_proceed");
      expect(s.ready).toBe(false);
      expect(s.liveShadow).toBe(0);
      expect(blockedOnlyByLive(s)).toBe(true);
    }
    // 5 real + 10 auto-mode is still only 5 live.
    const mixed = [...replayed, ...mk("auto"), ...Array.from({ length: 5 }, (_, i) => rec(200 + i))];
    expect(promotionStatus(mixed, "ask_or_proceed").liveShadow).toBe(5);
  });

  it("a live would-act miss blocks READY", () => {
    const live = Array.from({ length: 10 }, (_, i) => rec(100 + i, i === 3 ? { outcome: "rejected" } : {}));
    const s = promotionStatus([...replayed, ...live], "ask_or_proceed");
    expect(s.ready).toBe(false);
    expect(s.missing.join()).toMatch(/live miss/);
  });

  it("the log keeps the source field", () => {
    const dir = tmp();
    appendRecord(dir, rec(1, { source: "replay" }));
    expect(readRecords(dir)[0]!.source).toBe("replay");
  });
});

describe("personify replay", () => {
  it("runs against the store in the CLI env and prints a per-type line", async () => {
    const home = tmp();
    const env = makeEnv(home, undefined, join(home, ".personify"));
    const store = openStore(env.dbPath);
    for (let i = 0; i < 40; i++) store.upsertDecision(decision(i));
    store.close();
    const r = await replayCommand([], env, engine().e);
    expect(r.code).toBe(0);
    const out = r.lines.join("\n");
    expect(out).toMatch(/Replayed 12 of your newest/);
    expect(out).toMatch(/would answer/);
    expect(out).toMatch(/not enough yet/);
    expect((await replayCommand(["--limit", "x"], env)).code).toBe(1);
  });
});

function parseAnswerError(reply: string): string {
  try {
    parseAnswer(reply, { type: "noul", instructions: "q" });
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected parseAnswer to throw");
}
