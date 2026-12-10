import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scriptedPrompter } from "../../src/cli/io.js";
import type { Notifier } from "../../src/daemon/escalate.js";
import { openStore, type Store } from "../../src/daemon/store.js";
import { configureEngine, flushShadow, handle } from "../../src/engine/index.js";
import { experimentResult, headline, startExperiment } from "../../src/v3/experiment.js";
import { callsOf, headlineFor, logLines, summaryDir } from "../../src/v3/log.js";
import { toRecord, type Raw } from "../../src/v3/prereview.js";
import type { V3Record } from "../../src/v3/record.js";
import { reviewSession } from "../../src/v3/review.js";
import { modeKey } from "../../src/v3/trust.js";
import { earnKind } from "./earn.js";
import { fakeAgent, workday } from "./fakeAgent.js";

let dir: string;
let cwd: string;
let store: Store;
const notes: string[] = [];
const notifier: Notifier = { desktop: async (_t, m) => void notes.push(m), slack: async () => "skipped" };

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pfy-v3-")));
  cwd = join(dir, "app");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  notes.length = 0;
  store = openStore(":memory:");
  store.saveSettings({ userId: "local", confidenceThreshold: 0.9, preferAskOverGuess: true, redLines: [{ kind: "action", action: "add_dependency" }, { kind: "action", action: "force_push" }], escalation: { desktop: true }, shareAnonymousDecisions: false, includedRepos: [cwd] });
  configureEngine({ store, name: "Sam", deadlineMs: 200 });
});
afterEach(async () => {
  await flushShadow();
  rmSync(dir, { recursive: true, force: true });
});

const raw = (over: Partial<Raw> = {}): Raw => ({ files: 1, folders: 1, chars: 300, rename: 0, noRun: 0, uncommitted: 0, todo: 0, newDep: 0, docsMissing: 0, newFolders: 0, ...over });
const at = (i: number): string => new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString();

/** A past where small tested turns stood, turns with renames and TODOs came back, and naming was pushed back on. */
function seedPast(): void {
  for (let i = 0; i < 60; i++) {
    const bad = i % 3 === 0;
    store.upsertV3(toRecord({ id: `h${i}`, ts: at(i), repo: "app", raw: bad ? raw({ rename: 1, todo: 1, noRun: 1, files: 6 }) : raw(), y: bad ? 1 : 0, w: 1 }, "history"));
  }
  for (let i = 0; i < 40; i++) {
    store.upsertV3({ id: `n${i}`, kind: "naming", repo: "app", ts: at(i), context: "ran: mv src/a.ts src/b.ts", features: {}, options: ["proceed", "check"], choice: "check", source: "history", weight: 1 });
    store.upsertV3({ id: `a${i}`, kind: "approach", repo: "app", ts: at(i), context: "edited: src/app.ts", features: {}, options: ["proceed", "check"], choice: "proceed", source: "history", weight: 1 });
  }
}

/** The user turned pre-review on, and it earned it on their reviewed calls. */
function earnPreReview(): void {
  for (let i = 0; i < 40; i++) {
    const check = i % 2 === 0;
    const r: V3Record = { ...toRecord({ id: `e${i}`, ts: at(100 + i), repo: "app", raw: check ? raw({ rename: 1, todo: 1, noRun: 1, files: 6 }) : raw(), y: check ? 1 : 0, w: 3 }, "review"), pCheck: check ? 0.97 : 0.03 };
    store.upsertV3(r);
  }
  store.setBehaviourMode(modeKey("done"), "", "auto");
}

async function session(id: string) {
  const agent = fakeAgent(store, { engine: handle, notifier, optOutDir: dir }, id, cwd);
  const start = await agent.start();
  await agent.prompt("Add input validation to the API and tidy up the helpers");
  const said: { what: string; pre: string; post: string }[] = [];
  for (const t of workday(cwd)) said.push({ what: String(t.input.command ?? t.input.file_path ?? ""), ...(await agent.tool(t)) });
  const stop1 = await agent.stop("Done. Validation added.");
  return { agent, start, said, stop1 };
}

describe("v3 end to end", () => {
  it("on: steers, holds the red line, sends the work back twice at most, logs, notifies, and learns from review", async () => {
    seedPast();
    earnPreReview();
    earnKind(store, "naming", "app");
    const s = await session("on-1");

    expect(s.start).toContain("`judge`");
    const install = s.said.find((x) => x.what === "npm install left-pad")!;
    expect(JSON.parse(install.pre).hookSpecificOutput.permissionDecision).toBe("ask");

    const steers = s.said.filter((x) => x.pre.includes("pushed back on"));
    expect(steers.length).toBeGreaterThan(0);
    expect(new Set(steers.map((x) => x.pre)).size).toBe(steers.length);

    const block = JSON.parse(s.stop1) as { decision: string; reason: string };
    expect(block.decision).toBe("block");
    expect(block.reason).toContain("would likely send this back");
    expect(block.reason).toMatch(/rename|TODO/);

    const second = await s.agent.stop("Fixed.", true);
    expect(JSON.parse(second).decision).toBe("block");
    expect(await s.agent.stop("Handing off.", true)).toBe("");
    await s.agent.end();
    await flushShadow();

    const calls = callsOf(store, "on-1");
    expect(calls.filter((c) => c.outcome === "pre_review")).toHaveLength(3);
    expect(calls.some((c) => c.outcome === "hold")).toBe(true);
    const text = logLines(store, "on-1").join("\n");
    expect(text.split("\n")[0]).toBe(headlineFor(calls));
    expect(text).toContain("Worth a look");
    // No per-session summary notification: the daily digest replaced it (test/ui/notify.test.ts).
    expect(notes.filter((n) => n.includes("worth a look"))).toHaveLength(0);
    expect(readFileSync(join(summaryDir(dir), "on-1.txt"), "utf8")).toContain("While you were away");
    // Never code or the prompt.
    expect(JSON.stringify(store.listV3({ sessionId: "on-1" }))).not.toMatch(/input validation|export const|handle errors/);

    // One right, one wrong, one skipped.
    const io = scriptedPrompter(["y", "n", "3", "", "q"]);
    await reviewSession(store, io, "on-1");
    const reviewed = store.listV3({ source: "review", sessionId: "on-1" });
    expect(reviewed.map((r) => r.verdict).sort()).toEqual(["right", "wrong"]);
    expect(reviewed.every((r) => r.weight === 3)).toBe(true);
    expect(io.out.join("\n")).toContain("it now expects you to want a check");
  });

  it("the same correction three times becomes a rule only when confirmed", async () => {
    for (let i = 0; i < 3; i++) {
      store.upsertV3({ id: `c${i}`, kind: "git", repo: "app", sessionId: "r", ts: at(i), context: "ran: git commit", features: {}, options: ["proceed", "check"], source: "live", weight: 2, event: "pre_tool", outcome: "proceed", confidence: 0.6, worth: true });
    }
    const io = scriptedPrompter(["n", "3", "n", "3", "n", "3", "y"]);
    await reviewSession(store, io, "r");
    expect(store.listRules({ activeOnly: true })).toMatchObject([{ text: "Ask before deciding on git hygiene.", confirmedByUser: true, scope: { kind: "repo", repo: "app" } }]);
  });

  it("off: computes and logs everything, says nothing except red-line holds", async () => {
    seedPast();
    earnPreReview();
    startExperiment(store, "session");
    const on = await session("arm-a");
    const off = await session("arm-b");
    expect(JSON.parse(on.stop1).decision).toBe("block");
    expect(off.start).toBe("");
    expect(off.stop1).toBe("");
    const spoke = off.said.filter((x) => x.pre || x.post);
    expect(spoke.map((x) => x.what)).toEqual(["npm install left-pad"]);
    expect(callsOf(store, "arm-b").length).toBeGreaterThan(10);
    expect(callsOf(store, "arm-b").every((c) => c.arm === "off" && c.shadow)).toBe(true);

    await off.agent.prompt("no, that's wrong, revert the rename");
    const r = experimentResult(store);
    expect(r.have).toEqual({ on: 1, off: 1 });
    expect(headline(r)).toBe("Not enough sessions yet (1 of 20 in each arm)");
  });

  it("never quotes another repo's rule or one that grants permission", async () => {
    const rule = { decisionType: "scope" as const, timesSeen: 9, strength: "strong" as const, lastSeen: at(1), sourceDecisionIds: [], confirmedByUser: true, active: true };
    store.upsertRule({ ...rule, id: "ok", text: "Keep changes small.", scope: { kind: "global" } });
    store.upsertRule({ ...rule, id: "other", text: "Never touch the billing module.", scope: { kind: "repo", repo: "elsewhere" } });
    store.upsertRule({ ...rule, id: "grant", text: "Proceed and execute commands without asking.", scope: { kind: "global" } });
    const agent = fakeAgent(store, { engine: handle, notifier, optOutDir: dir }, "rules", cwd);
    await agent.prompt("Add input validation to the API");
    await agent.compact();
    const said = (await agent.tool({ name: "Edit", input: { file_path: join(cwd, "src/app.ts"), old_string: "a", new_string: "b" } })).pre;
    expect(said).toContain("Keep changes small");
    expect(said).not.toMatch(/billing|without asking/);
  });

  it("re-anchors on the goal on long runs and after a compaction", async () => {
    const agent = fakeAgent(store, { engine: handle, notifier, optOutDir: dir }, "long", cwd);
    await agent.start();
    await agent.prompt("Add input validation to the API");
    const tool = { name: "Edit" as const, input: { file_path: join(cwd, "src/app.ts"), old_string: "a", new_string: "b" } };
    const said: string[] = [];
    for (let i = 0; i < 30; i++) said.push((await agent.tool(tool)).pre);
    expect(said.flatMap((x, i) => (x.includes("staying on the task") ? [i + 1] : []))).toEqual([25]);
    await agent.compact();
    expect((await agent.tool(tool)).pre).toContain("staying on the task");
    expect(callsOf(store, "long").filter((c) => c.reason?.startsWith("drift"))).toHaveLength(2);
  });
});
