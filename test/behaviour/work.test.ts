/** The work check through the real server path: shadow, labels, one block with the user's reason, pause. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { autoCommand } from "../../src/cli/auto.js";
import { makeEnv } from "../../src/cli/env.js";
import { openStore } from "../../src/daemon/store.js";
import { configureEngine } from "../../src/engine/index.js";
import { WORK_KEY, workStatus } from "../../src/engine/behaviour/work.js";
import { rework, reworkLine } from "../../src/engine/behaviour/workLive.js";
import type { WorkRecord } from "../../src/engine/behaviour/workTypes.js";
import type { ScoringEngine } from "../../src/daemon/localScoring.js";
import { rig, stop, type Rig } from "./helpers.js";

const likely: ScoringEngine = { version: "t", score: async (input) => Object.fromEntries(Object.keys(input.questions).map((k) => [k, { type: "noul", p: 0.99 }])) };

let root: string;
let r: Rig;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pf-work-")));
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "src", "api"), { recursive: true });
  writeFileSync(join(root, "src", "api", "orders.ts"), "x");
  r = rig({ scoring: likely, llm: { complete: async () => '{"p_object": 0.01}' } });
  r.store.saveSettings({ ...r.store.getSettings()!, includedRepos: [root] });
});
afterEach(() => {
  configureEngine(undefined);
  r.store.close();
  rmSync(root, { recursive: true, force: true });
});

const repo = (): string => root.split("/").pop()!;
const send = (event: string, payload: object = {}) => r.send(event, { cwd: root, ...payload });
const edit = async (file = "src/api/orders.ts") => {
  const input = { tool_name: "Edit", tool_input: { file_path: join(root, file), old_string: "SECRET-OLD", new_string: "SECRET-NEW" } };
  await send("PreToolUse", input);
  await send("PostToolUse", { ...input, tool_response: {} });
};
const turn = async (text = "add the endpoint") => {
  await send("UserPromptSubmit", { prompt: text });
  await edit();
  return send("Stop", stop("Done."));
};
/** Enough turns in this folder the user sent back. */
const history = (n: number, over: Partial<WorkRecord> = {}): void => {
  for (let i = 0; i < n; i++) {
    r.store.upsertWork({ id: `h${i}`, sessionId: `old${i}`, repo: repo(), ts: `2026-01-01T00:${String(i % 60).padStart(2, "0")}:00.000Z`, files: ["src/api/users.ts"], added: 10, removed: 0, created: 0, summary: "s", label: "edit", live: false, source: "history", ...over });
  }
};

describe("the work check", () => {
  it("watches: records paths and sizes, scores, says nothing, and labels from the next message", async () => {
    expect(await turn()).toBeNull();
    let [w] = r.store.listWork();
    expect(w).toMatchObject({ files: ["src/api/orders.ts"], live: false });
    expect(w!.added).toBe("SECRET-NEW".length);
    expect(w!.p).toBeGreaterThan(0);
    expect(w!.label).toBeUndefined();
    expect(JSON.stringify(r.store.listWork())).not.toContain("SECRET");
    await send("UserPromptSubmit", { prompt: "no, revert that" });
    expect(r.store.listWork()[0]!.label).toBe("reject");

    await edit();
    await send("Stop", stop("Done."));
    writeFileSync(join(root, "src", "api", "orders.ts"), "the user rewrote this");
    await send("UserPromptSubmit", { prompt: "now add tests" });
    await turn("and docs");
    await send("UserPromptSubmit", { prompt: "great, thanks" });
    [w] = [r.store.listWork()[1]!];
    expect(r.store.listWork().map((x) => x.label)).toEqual(["reject", "edit", "accept"]);
  });

  it("does not turn on before it is ready", () => {
    const env = makeEnv(root, 0, join(root, "data"));
    mkdirSync(env.personifyDir);
    openStore(env.dbPath).close();
    const out = autoCommand(["on", WORK_KEY], env);
    expect(out.code).toBe(1);
    expect(out.lines[0]).toContain("Not ready");
  });

  it("on and sure, blocks the stop once with the user's record; undoing it turns it off", async () => {
    history(8);
    r.on(WORK_KEY);
    const out = await turn();
    expect(out).toMatchObject({ decision: "block" });
    expect(out!.reason).toContain("Sam usually rewrites or sends back changes to src/api/*");
    await edit();
    expect(await send("Stop", stop("Done.", { stop_hook_active: true }))).toBeNull();
    expect(await send("Stop", stop("Done."))).toBeNull();
    await send("UserPromptSubmit", { prompt: "why did you do that? undo it" });
    expect(r.store.listBehaviourModes().find((m) => m.name === WORK_KEY)!.mode).toBe("shadow");
    expect(r.store.listWork().find((x) => x.auto)!.reversed).toBe(true);
  });

  it("never blocks without enough of the user's own record, however sure the model is", async () => {
    history(2);
    r.on(WORK_KEY);
    expect(await turn()).toBeNull();
    expect(r.store.listWork().at(-1)!.held).toBe(true);
  });

  it("needs the same gates, calibration included", () => {
    history(60, { p: 0.95, raw: 0.95, threshold: 0.9, source: undefined, mode: "default" });
    expect(workStatus(r.store).ready).toBe(true);
    history(60, { p: 0.6, raw: 0.6, threshold: 0.9, source: undefined, mode: "default" });
    expect(workStatus(r.store).missing.join()).toContain("calibration error");
  });
});

describe("the rework line", () => {
  const now = Date.parse("2026-12-07T00:00:00Z");
  const at = (daysAgo: number, label: WorkRecord["label"], i: number): WorkRecord => ({ id: `r${i}`, sessionId: `s${i}`, ts: new Date(now - daysAgo * 86_400_000).toISOString(), files: ["a"], added: 1, removed: 0, created: 0, summary: "s", ...(label ? { label } : {}), live: false, source: "history" });

  it("compares this week with the four before it", () => {
    const records = [at(1, "accept", 1), at(2, "edit", 2), at(10, "reject", 3), at(20, "edit", 4), at(30, "accept", 5), at(3, undefined, 6), at(60, "edit", 7)];
    expect(reworkLine(rework(records, now))).toBe("Rework: 67% of agent turns (the 4 weeks before; 2 of 3) → 50% this week (1 of 2)");
    expect(reworkLine(rework([], now))).toContain("no agent turns");
  });
});
