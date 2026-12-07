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
  const base = () => ({ env: t.env, llm: () => llm, pathVar: "", replay: async () => undefined });
  /** Repo 1, keep the red lines, no extra path, then yes or no to the hooks. */
  const answers = (hooks: "y" | "n") => ["1", "", "n", hooks];

  it("runs the 5 steps into a temp home and ends by only watching", async () => {
    t = tempHome();
    const repo = seed();
    const log: string[] = [];
    const io = scriptedPrompter(answers("y"));
    const r = await runInit({ ...base(), io, daemon: daemon(log) });

    expect(r.completed).toBe(true);
    expect(r.includedRepos).toEqual([repo]);
    expect(r.rules).toBe(1); // the repo-scoped duplicate of the global rule is collapsed
    expect(log).toEqual(["start"]);
    expect(isInstalled(t.env.claudeSettingsPath)).toBe(true);
    expect(JSON.parse(readFileSync(t.env.claudeSettingsPath, "utf8")).model).toBe("x");

    const store = openStore(t.env.dbPath);
    const s = store.getSettings("local")!;
    expect(s.includedRepos).toEqual([repo]);
    expect(s.redLines.map((l) => (l.kind === "action" ? l.action : l.glob))).toEqual(["credential_access", "delete_files", "force_push", "db_migration"]);
    expect(s.shareAnonymousDecisions).toBe(false);
    expect(store.listRules().some((x) => x.confirmedByUser)).toBe(false);
    expect(store.listAutonomy().map((a) => a.mode)).toEqual(Array(6).fill("shadow"));
    store.close();

    const out = io.out.join("\n");
    for (const head of ["Check your setup", "Choose what it learns from", "What it learned", "Your red lines", "Connect"].map((h, i) => `Step ${i + 1} of 5 · ${h}`)) expect(out).toContain(head);
    expect(out).toMatch(/From \d+ past decisions in \d+ sessions: you approved \d+, refused \d+, corrected \d+/);
    expect(out).toContain("· Prefer the stdlib over new dependencies.");
    expect(out).toContain("Not enough past prompts to try it on yet.");
    expect(out).toContain("You're set up. Personify is now watching.");
    expect(out).toMatch(/It needs about \d+ more answered prompts before it can help\./);
    expect(out).toContain("personify auto on ask_or_proceed");
    // Words a new user shouldn't have to know.
    expect(out).not.toMatch(/shadow|escalat|drift|inject|promot|labell|would[- ]act|decision type/i);
    for (const cmd of ["status", "disconnect"]) expect(out).toContain(`personify ${cmd}`);
  });

  it("--yes asks nothing: all repos, default red lines, every agent, and says what it did", async () => {
    t = tempHome();
    const repo = seed();
    const io = scriptedPrompter([]);
    const r = await runInit({ ...base(), io, daemon: daemon([]), yes: true });
    expect(r.completed).toBe(true);
    expect(r.includedRepos).toEqual([repo]);
    expect(r.connect?.connected).toEqual(["claude_code"]);
    const out = io.out.join("\n");
    expect(out).toMatch(/NEVER READS/);
    expect(out).toContain("Learning from 1 repo.");
    expect(out).toContain("Red lines: credential access (always on), delete files, force push, db migration.");
    expect(out).toContain("Claude Code: added.");
  });

  it("quitting at step 2 leaves no learned data and does not touch configs", async () => {
    t = tempHome();
    seed();
    const before = readFileSync(t.env.claudeSettingsPath, "utf8");
    const r = await runInit({ ...base(), io: scriptedPrompter(["q"]), daemon: daemon([]) });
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
    const io = scriptedPrompter(answers("n"));
    const r = await runInit({ ...base(), io, daemon: daemon(log) });
    expect(r.completed).toBe(true);
    expect(readFileSync(t.env.claudeSettingsPath, "utf8")).toBe(before);
    expect(log).toEqual([]);
    expect(io.out.join("\n")).toContain("not connected to any agent");
  });

  it("works without a model: decisions kept, no rules, nothing sent", async () => {
    t = tempHome();
    seed();
    const io = scriptedPrompter(answers("n"));
    const r = await runInit({ ...base(), io, daemon: daemon([]), llm: () => undefined });
    expect(r.rules).toBe(0);
    expect(r.decisions).toBeGreaterThan(0);
    expect(io.out.join("\n")).toContain("No model was ready");
  });

  it("includes no repos when none are checked, and scans nothing", async () => {
    t = tempHome();
    seed();
    const r = await runInit({ io: scriptedPrompter(["n", "", "n", "n"]), env: t.env, daemon: daemon([]), llm: () => llm, pathVar: "" });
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
    await runInit({ io: scriptedPrompter(["1", "", "n", "n"]), replay: async () => undefined, env: t.env, daemon: daemon([]), llm: () => llm, pathVar: "" });
    const store = openStore(t.env.dbPath);
    store.upsertAutonomy({ decisionType: "scope", mode: "auto", sampleSize: 12 });
    store.close();
    await runInit({ io: scriptedPrompter(["1", "", "n", "n"]), replay: async () => undefined, env: t.env, daemon: daemon([]), llm: () => llm, pathVar: "" });
    const again = openStore(t.env.dbPath);
    expect(again.listAutonomy().find((a) => a.decisionType === "scope")?.mode).toBe("auto");
    again.close();
  });

  it("a re-run cannot drop the credential red line", async () => {
    t = tempHome();
    seed();
    await runInit({ io: scriptedPrompter(["1", "", "n", "n"]), replay: async () => undefined, env: t.env, daemon: daemon([]), llm: () => llm, pathVar: "" });
    const store = openStore(t.env.dbPath);
    const cur = store.getSettings("local")!;
    store.saveSettings({ ...cur, redLines: [] }); // simulate a tampered/older settings row
    store.close();
    await runInit({ io: scriptedPrompter(["1", "", "n", "n"]), replay: async () => undefined, env: t.env, daemon: daemon([]), llm: () => llm, pathVar: "" });
    const again = openStore(t.env.dbPath);
    expect(again.getSettings("local")!.redLines[0]).toEqual({ kind: "action", action: "credential_access" });
    again.close();
  });

  it("done screen reflects whether anything was connected", () => {
    const none = doneScreen({ connect: { connected: [], declined: ["claude_code"], failed: [] }, needed: "N" }).join("\n");
    expect(none).toContain("not connected");
    expect(none).not.toContain("now watching");
    const both = doneScreen({ connect: { connected: ["claude_code", "cursor"], declined: [], failed: [] }, needed: "It needs about 10 more prompts you answer yourself before it can help." }).join("\n");
    expect(both).toContain("Use Claude Code or Cursor as usual.");
    expect(both).toContain("about 10 more prompts you answer yourself");
    expect(both).toContain("Each agent earns its own trust");
  });
});
