import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonControl } from "../../src/cli/daemonControl.js";
import { doneScreen, runInit } from "../../src/cli/init.js";
import { scriptedPrompter } from "../../src/cli/io.js";
import { isInstalled } from "../../src/daemon/install/claudeCode.js";
import { openStore } from "../../src/daemon/store.js";
import type { LlmClient } from "../../src/engine/llm.js";
import { makeRepo, projectDirFor, tempHome } from "./helpers.js";

const FIXTURE = new URL("../fixtures/transcripts/correction.jsonl", import.meta.url);
let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

const daemon = (log: string[]): DaemonControl => ({
  async isUp() { return false; },
  async start() { log.push("start"); return { started: true }; },
  async stop() { return { stopped: true }; },
});

const llm: LlmClient = {
  async complete({ user }) {
    const idx = [...user.matchAll(/"i":(\d+)/g)].map((m) => Number(m[1]));
    return JSON.stringify([{ text: "Prefer the stdlib over new dependencies", scope: "global", strength: "strong", sourceIndexes: idx }]);
  },
};

function seed(): string {
  const repo = makeRepo(t.home, "myapp");
  for (const s of ["a1", "a2"]) {
    const raw = readFileSync(FIXTURE, "utf8").replaceAll("/home/test/proj-alpha", repo).replaceAll("sess-alpha-0001", s);
    mkdirSync(join(t.env.claudeProjectsDir, projectDirFor(repo)), { recursive: true });
    writeFileSync(join(t.env.claudeProjectsDir, projectDirFor(repo), `${s}.jsonl`), raw);
  }
  mkdirSync(t.env.claudeDir, { recursive: true });
  writeFileSync(t.env.claudeSettingsPath, JSON.stringify({ model: "x" }));
  return repo;
}

describe("personify init", () => {
  it("runs the whole flow into a temp home and ends in shadow mode", async () => {
    t = tempHome();
    const repo = seed();
    const log: string[] = [];
    // consent y, repos 1, rules accept, red lines "2" (delete files), trust dial keep, connect claude y
    const io = scriptedPrompter(["y", "1", "", "2", "", "y"]);
    const r = await runInit({ io, env: t.env, daemon: daemon(log), llm: () => llm, pathVar: "" });

    expect(r.completed).toBe(true);
    expect(r.includedRepos).toEqual([repo]);
    expect(r.rules).toBe(1); // the repo-scoped duplicate of the global rule is collapsed
    expect(log).toEqual(["start"]);
    expect(isInstalled(t.env.claudeSettingsPath)).toBe(true);
    expect(JSON.parse(readFileSync(t.env.claudeSettingsPath, "utf8")).model).toBe("x");

    const store = openStore(t.env.dbPath);
    const s = store.getSettings("local")!;
    expect(s.includedRepos).toEqual([repo]);
    expect(s.redLines).toEqual([{ kind: "action", action: "credential_access" }, { kind: "action", action: "delete_files" }]);
    expect(s.shareAnonymousDecisions).toBe(false);
    const learned = store.listRules();
    expect(learned.some((x) => x.confirmedByUser)).toBe(false); // Enter keeps, never confirms
    expect(learned.map((x) => x.strength).sort()).toEqual(["strong"]);
    expect(store.listAutonomy().map((a) => a.mode)).toEqual(Array(6).fill("shadow"));
    store.close();

    const out = io.out.join("\n");
    for (const n of [1, 2, 3, 4, 5, 6, 7]) expect(out).toContain(`Step ${n}/7`);
    expect(out).toContain("Mode: SHADOW");
    expect(out).toContain("ACTIVE: injects your goal, rules and red lines at session start; asks agents to verify once before finishing; holds red-line actions for your approval.");
    expect(out).toContain("SHADOW: predicts your decisions and records them, but never answers for you.");
    expect(out).not.toMatch(/does not act|block anything/i);
    expect(out).toMatch(/STRONG/);
    expect(out).toMatch(/REPO-SPECIFIC/);
    expect(out).toContain("Things you've pushed back on before");
    // onboarding must never claim accuracy
    expect(out).not.toMatch(/accura|backtest|\d+(\.\d+)?\s?%/i);
    for (const cmd of ["status", "inbox", "forget", "disconnect"]) expect(out).toContain(`personify ${cmd}`);
  });

  it("declining consent leaves no learned data and does not touch configs", async () => {
    t = tempHome();
    seed();
    const before = readFileSync(t.env.claudeSettingsPath, "utf8");
    const r = await runInit({ io: scriptedPrompter(["n"]), env: t.env, daemon: daemon([]), llm: () => llm });
    expect(r.completed).toBe(false);
    expect(existsSync(t.env.dbPath)).toBe(false);
    expect(existsSync(t.env.auditPath)).toBe(false); // nothing was opened, so nothing was logged
    expect(readFileSync(t.env.claudeSettingsPath, "utf8")).toBe(before);
  });

  it("declining the install keeps the learning but modifies no config and starts no daemon", async () => {
    t = tempHome();
    seed();
    const before = readFileSync(t.env.claudeSettingsPath, "utf8");
    const log: string[] = [];
    const r = await runInit({ io: scriptedPrompter(["y", "1", "", "", "", "n"]), env: t.env, daemon: daemon(log), llm: () => llm, pathVar: "" });
    expect(r.completed).toBe(true);
    expect(readFileSync(t.env.claudeSettingsPath, "utf8")).toBe(before);
    expect(log).toEqual([]);
  });

  it("works without an API key: decisions kept, no rules, nothing sent", async () => {
    t = tempHome();
    seed();
    const io = scriptedPrompter(["y", "1", "", "", "", "n"]);
    const r = await runInit({ io, env: t.env, daemon: daemon([]), llm: () => undefined, pathVar: "" });
    expect(r.rules).toBe(0);
    expect(r.decisions).toBeGreaterThan(0);
    expect(io.out.join("\n")).toContain("No local model was ready");
  });

  it("includes no repos when none are checked, and scans nothing", async () => {
    t = tempHome();
    seed();
    const r = await runInit({ io: scriptedPrompter(["y", "", "", "", "", "n"]), env: t.env, daemon: daemon([]), llm: () => llm, pathVar: "" });
    expect(r.includedRepos).toEqual([]);
    expect(r.decisions).toBe(0);
  });

  it("stops early when no agent is installed", async () => {
    t = tempHome();
    const io = scriptedPrompter([]);
    expect((await runInit({ io, env: t.env, daemon: daemon([]) })).completed).toBe(false);
    expect(io.out.join("\n")).toContain("No supported agent found");
  });

  it("re-running init does not clobber a mode already chosen", async () => {
    t = tempHome();
    seed();
    await runInit({ io: scriptedPrompter(["y", "1", "", "", "", "n"]), env: t.env, daemon: daemon([]), llm: () => llm, pathVar: "" });
    const store = openStore(t.env.dbPath);
    store.upsertAutonomy({ decisionType: "scope", mode: "auto", sampleSize: 12 });
    store.close();
    await runInit({ io: scriptedPrompter(["y", "1", "", "", "", "n"]), env: t.env, daemon: daemon([]), llm: () => llm, pathVar: "" });
    const again = openStore(t.env.dbPath);
    expect(again.listAutonomy().find((a) => a.decisionType === "scope")?.mode).toBe("auto");
    again.close();
  });

  it("a re-run cannot drop the credential red line", async () => {
    t = tempHome();
    seed();
    await runInit({ io: scriptedPrompter(["y", "1", "", "", "", "n"]), env: t.env, daemon: daemon([]), llm: () => llm, pathVar: "" });
    const store = openStore(t.env.dbPath);
    const cur = store.getSettings("local")!;
    store.saveSettings({ ...cur, redLines: [] }); // simulate a tampered/older settings row
    store.close();
    await runInit({ io: scriptedPrompter(["y", "1", "", "", "", "n"]), env: t.env, daemon: daemon([]), llm: () => llm, pathVar: "" });
    const again = openStore(t.env.dbPath);
    expect(again.getSettings("local")!.redLines[0]).toEqual({ kind: "action", action: "credential_access" });
    again.close();
  });

  it("done screen reflects whether anything was connected", () => {
    const text = doneScreen({ connected: [], declined: ["claude_code"], failed: [] }).join("\n");
    expect(text).toContain("not connected");
    expect(text).not.toContain("ACTIVE:");
  });
});
