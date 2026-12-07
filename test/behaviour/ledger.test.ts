import { describe, expect, it } from "vitest";
import { openStore } from "../../src/daemon/store.js";
import { behaviourMode, behaviourStatus, calibrate, MAX_ECE } from "../../src/engine/behaviour/ledger.js";
import { PROMOTION } from "../../src/daemon/autoAnswer.js";
import type { BehaviourRecord } from "../../src/shared/schema.js";

let n = 0;
const rec = (extra: Partial<BehaviourRecord> = {}): BehaviourRecord => ({
  id: `r${n++}`,
  behaviour: "done",
  category: "done_ness",
  repo: "app",
  sessionId: "s",
  ts: new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString(),
  outcome: "accepted",
  raw: 0.99,
  p: 0.99,
  threshold: 0.9,
  live: false,
  mode: "default",
  ...extra,
});
const filled = (count: number, extra: (i: number) => Partial<BehaviourRecord> = () => ({})) => {
  const store = openStore(":memory:");
  for (let i = 0; i < count; i++) store.upsertBehaviour(rec(extra(i)));
  return store;
};

describe("readiness", () => {
  it("uses the permission gates", () => {
    const s = behaviourStatus(filled(PROMOTION.minLabelled - 1), "done_ness");
    expect(s.ready).toBe(false);
    expect(s.missing).toContain("1 more answered prompts");
    expect(behaviourStatus(filled(PROMOTION.minLabelled), "done_ness")).toMatchObject({ ready: true, precision: 1, missing: [] });
  });

  it("also requires calibration error under 0.05", () => {
    const store = filled(100, (i) => (i < 50 ? { p: 0.99 } : { p: 0.5 }));
    const s = behaviourStatus(store, "done_ness");
    expect(s.precision).toBe(1);
    expect(s.ece!).toBeGreaterThanOrEqual(MAX_ECE);
    expect(s.ready).toBe(false);
    expect(s.missing).toEqual([expect.stringMatching(/^calibration error/)]);
    expect(s.brier).not.toBeNull();
  });

  it("does not count replayed history or self-approving modes as live", () => {
    expect(behaviourStatus(filled(60, () => ({ source: "replay" })), "done_ness").liveShadow).toBe(0);
    expect(behaviourStatus(filled(60, () => ({ mode: "bypassPermissions" })), "done_ness").liveShadow).toBe(0);
  });

  it("is tracked per repo as well as everywhere", () => {
    const store = filled(60, (i) => ({ repo: i < 55 ? "app" : "other" }));
    expect(behaviourStatus(store, "done_ness", "app").ready).toBe(true);
    expect(behaviourStatus(store, "done_ness", "other").ready).toBe(false);
    store.setBehaviourMode("done_ness", "app", "auto");
    expect(behaviourMode(store, "done_ness", "app")).toBe("auto");
    expect(behaviourMode(store, "done_ness", "other")).toBe("shadow");
  });

  it("serves a calibrated probability, not the raw one", async () => {
    const store = filled(40, (i) => ({ raw: 0.97, outcome: i % 2 ? "accepted" : "rejected" }));
    expect(await calibrate(store, "done", "done_ness", 0.97)).toBeLessThan(0.8);
  });
});
