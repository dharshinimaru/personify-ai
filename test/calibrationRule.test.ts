import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonControl } from "../src/cli/daemonControl.js";
import { ensureShadowMode } from "../src/cli/init.js";
import { statusLines } from "../src/cli/status.js";
import { ActionPrior } from "../src/daemon/actionPrior.js";
import { modeOf, promotionStatus, type PermissionRecord } from "../src/daemon/autoAnswer.js";
import { openStore } from "../src/daemon/store.js";
import { tempHome } from "./cli/helpers.js";

let t: ReturnType<typeof tempHome> | undefined;
afterEach(() => t?.cleanup());

/** Says 91% sure, is right every time: off by 0.09. */
const records = (p: number, n = 60): PermissionRecord[] =>
  Array.from({ length: n }, (_, i) => ({ ts: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), type: "ask_or_proceed", tool: "Bash", p, threshold: 0.9, outcome: "accepted", live: false, mode: "default" }));
const down: DaemonControl = { isUp: async () => false, start: async () => ({ started: false }), stop: async () => ({ stopped: false }) };

describe("calibration rule for permission types", () => {
  it("keeps a poorly calibrated type from becoming ready", () => {
    expect(promotionStatus(records(0.91), "ask_or_proceed")).toMatchObject({ ready: false, missing: ["calibration error 0.090 (needs under 0.05)"] });
    expect(promotionStatus(records(0.98), "ask_or_proceed").ready).toBe(true);
  });

  it("never turns off a type that is already on: status warns instead", async () => {
    t = tempHome();
    const store = openStore(t.env.dbPath);
    ensureShadowMode(store);
    store.upsertAutonomy({ decisionType: "ask_or_proceed", mode: "auto", sampleSize: 60 });
    writeFileSync(join(t.env.personifyDir, "permission-log.jsonl"), records(0.91).map((r) => JSON.stringify(r)).join("\n") + "\n");
    const out = (await statusLines(t.env, down)).join("\n");
    expect(out).toContain("It stays on");
    expect(out).toContain("calibration error 0.090");
    expect(modeOf(store, "ask_or_proceed")).toBe("auto");
    store.close();
  });
});

describe("when a calibrated score may act", () => {
  const prior = (approved: number, rejected: number): ActionPrior => {
    const p = new ActionPrior();
    for (let i = 0; i < approved; i++) p.observe("Bash:x", true);
    for (let i = 0; i < rejected; i++) p.observe("Bash:x", false);
    return p;
  };
  it("needs your own approvals of that action, or a score that clears the bar by itself", () => {
    expect(prior(0, 0).mayAct("Bash:x", 0.6, 0.9)).toBe(false);
    expect(prior(1, 0).mayAct("Bash:x", 0.6, 0.9)).toBe(false);
    expect(prior(2, 0).mayAct("Bash:x", 0.6, 0.9)).toBe(true);
    expect(prior(0, 0).mayAct("Bash:x", 0.95, 0.9)).toBe(true);
    expect(prior(0, 0).mayAct(null, 0.6, 0.9)).toBe(false);
  });
  it("never acts on an action you refuse more than 1 time in 10", () => {
    expect(prior(5, 1).mayAct("Bash:x", 0.99, 0.9)).toBe(false);
    expect(prior(50, 1).mayAct("Bash:x", 0.6, 0.9)).toBe(true);
  });
});
