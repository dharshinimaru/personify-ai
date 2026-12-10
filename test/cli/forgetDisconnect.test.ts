import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installFor } from "../../src/cli/connect.js";
import type { DaemonControl } from "../../src/cli/daemonControl.js";
import { disconnect } from "../../src/cli/disconnect.js";
import { forgetAll, forgetRepo, forgetRule, listBackups } from "../../src/cli/forget.js";
import { scriptedPrompter } from "../../src/cli/io.js";
import { isInstalled } from "../../src/daemon/install/claudeCode.js";
import { openStore } from "../../src/daemon/store.js";
import type { Decision, Rule } from "../../src/shared/schema.js";
import { tempHome } from "./helpers.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

function daemon(log: string[]): DaemonControl {
  return { isUp: async () => false, start: async () => ({ started: true }), stop: async () => (log.push("stop"), { stopped: true }) };
}

const USER_SETTINGS = JSON.stringify({ model: "opus", hooks: { Stop: [{ hooks: [{ type: "command", command: "mine" }] }] } }, null, 2);

function setup(): void {
  mkdirSync(t.env.claudeDir, { recursive: true });
  mkdirSync(t.env.cursorDir, { recursive: true });
  mkdirSync(t.env.codexDir, { recursive: true });
  writeFileSync(t.env.claudeSettingsPath, USER_SETTINGS);
  writeFileSync(t.env.cursorHooksPath, JSON.stringify({ version: 1, hooks: { stop: [{ command: "user-cursor" }] } }));
  for (const a of ["claude_code", "cursor", "codex"] as const) expect(installFor(t.env, a).ok).toBe(true);
  const store = openStore(t.env.dbPath);
  store.upsertRule({ id: "abcdef1234", text: "no new deps", decisionType: "scope", scope: { kind: "global" }, timesSeen: 2, strength: "weak", lastSeen: "2026-01-01T00:00:00Z", sourceDecisionIds: [], confirmedByUser: true, active: true });
  store.upsertRule({ id: "abcdef9999", text: "keep tests", decisionType: "scope", scope: { kind: "global" }, timesSeen: 2, strength: "weak", lastSeen: "2026-01-01T00:00:00Z", sourceDecisionIds: [], confirmedByUser: true, active: true });
  store.close();
}

describe("disconnect", () => {
  it("removes only personify hooks, stops the daemon, keeps data", async () => {
    t = tempHome();
    setup();
    const log: string[] = [];
    const r = await disconnect(t.env, daemon(log));
    expect(r.failures).toBe(0);
    expect(isInstalled(t.env.claudeSettingsPath)).toBe(false);
    const settings = JSON.parse(readFileSync(t.env.claudeSettingsPath, "utf8"));
    expect(settings.model).toBe("opus");
    expect(JSON.stringify(settings.hooks)).toContain("mine");
    expect(JSON.stringify(settings)).not.toContain("personify-hook");
    expect(readFileSync(t.env.cursorHooksPath, "utf8")).toContain("user-cursor");
    expect(readFileSync(t.env.cursorHooksPath, "utf8")).not.toContain("personify-hook");
    expect(log).toEqual(["stop"]);
    expect(existsSync(t.env.dbPath)).toBe(true);
  });

  it("is a clean no-op on a machine with nothing installed", async () => {
    t = tempHome();
    const r = await disconnect(t.env, daemon([]));
    expect(r.failures).toBe(0);
    expect(existsSync(t.env.claudeSettingsPath)).toBe(false);
    expect(existsSync(t.env.cursorHooksPath)).toBe(false);
    expect(existsSync(t.env.codexDir)).toBe(false);
    expect(r.lines.join("\n")).not.toContain("disconnected (");
  });

  it("reports a malformed config as a failure and leaves it untouched", async () => {
    t = tempHome();
    mkdirSync(t.env.claudeDir, { recursive: true });
    writeFileSync(t.env.claudeSettingsPath, "{ nope");
    const r = await disconnect(t.env, daemon([]));
    expect(r.failures).toBe(1);
    expect(readFileSync(t.env.claudeSettingsPath, "utf8")).toBe("{ nope");
  });
});

describe("forget --all", () => {
  it("cancelled by default, changing nothing", async () => {
    t = tempHome();
    setup();
    const log: string[] = [];
    const r = await forgetAll(t.env, scriptedPrompter([""]), { daemon: daemon(log) });
    expect(r.wiped).toBe(false);
    expect(existsSync(t.env.dbPath)).toBe(true);
    expect(isInstalled(t.env.claudeSettingsPath)).toBe(true);
    expect(log).toEqual([]);
  });

  it("wipes ~/.personify, uninstalls every hook, keeps user settings, lists leftover backups", async () => {
    t = tempHome();
    setup();
    writeFileSync(t.env.auditPath, "{}\n");
    writeFileSync(join(t.env.personifyDir, "daemon.pid"), "1");
    const log: string[] = [];
    const r = await forgetAll(t.env, scriptedPrompter(["y"]), { daemon: daemon(log) });
    expect(r.wiped).toBe(true);
    expect(existsSync(t.env.personifyDir)).toBe(false);
    expect(isInstalled(t.env.claudeSettingsPath)).toBe(false);
    expect(JSON.parse(readFileSync(t.env.claudeSettingsPath, "utf8")).model).toBe("opus");
    for (const f of [t.env.claudeSettingsPath, t.env.cursorHooksPath, join(t.env.codexDir, "hooks.json")]) {
      if (existsSync(f)) expect(readFileSync(f, "utf8")).not.toContain("personify-hook");
    }
    expect(log).toEqual(["stop"]);
    const backups = listBackups(t.env);
    expect(backups.length).toBeGreaterThan(0);
    expect(r.lines.join("\n")).toContain("Backups left in place");
    // nothing but backups and user files remain under the agent dirs
    expect(readdirSync(t.home).filter((f) => f === ".personify")).toEqual([]);
  });

  it("asks to delete the backups too, and deletes them only on yes", async () => {
    t = tempHome();
    setup();
    const io = scriptedPrompter(["y", "y"]);
    const r = await forgetAll(t.env, io, { daemon: daemon([]) });
    expect(io.out.join("\n")).toContain("Delete these backups too? [y/N]");
    expect(r.lines.join("\n")).toMatch(/Deleted \d+ backup/);
    expect(listBackups(t.env)).toEqual([]);
    expect(JSON.parse(readFileSync(t.env.claudeSettingsPath, "utf8")).model).toBe("opus"); // user config untouched
  });

  it("--yes wipes data but never deletes the backups", async () => {
    t = tempHome();
    setup();
    await forgetAll(t.env, scriptedPrompter([]), { yes: true, daemon: daemon([]) });
    expect(listBackups(t.env).length).toBeGreaterThan(0);
  });

  it("--yes skips the prompt", async () => {
    t = tempHome();
    setup();
    const r = await forgetAll(t.env, scriptedPrompter([]), { yes: true, daemon: daemon([]) });
    expect(r.wiped).toBe(true);
  });

  it("does not delete data when a hook can't be removed", async () => {
    t = tempHome();
    setup();
    writeFileSync(t.env.claudeSettingsPath, "{ broken");
    const r = await forgetAll(t.env, scriptedPrompter([]), { yes: true, daemon: daemon([]) });
    expect(r.wiped).toBe(false);
    expect(existsSync(t.env.dbPath)).toBe(true);
    expect(readFileSync(t.env.claudeSettingsPath, "utf8")).toBe("{ broken");
  });

  it("refuses to delete a directory that isn't a .personify folder", async () => {
    t = tempHome();
    const env = { ...t.env, personifyDir: t.home };
    const r = await forgetAll(env, scriptedPrompter([]), { yes: true, daemon: daemon([]) });
    expect(r.wiped).toBe(false);
    expect(existsSync(t.home)).toBe(true);
  });
});

describe("forget <rule>", () => {
  it("deletes exactly one rule by unique prefix", () => {
    t = tempHome();
    setup();
    expect(forgetRule(t.env, "abcdef1").ok).toBe(true);
    const s = openStore(t.env.dbPath);
    expect(s.listRules().map((r) => r.id)).toEqual(["abcdef9999"]);
    s.close();
  });

  it("refuses ambiguous or unknown ids, lists rules when none given", () => {
    t = tempHome();
    setup();
    expect(forgetRule(t.env, "abcdef").ok).toBe(false);
    expect(forgetRule(t.env, "zzzzzz").ok).toBe(false);
    const usage = forgetRule(t.env, "").lines.join("\n");
    expect(usage).toContain("no new deps");
    const s = openStore(t.env.dbPath);
    expect(s.listRules()).toHaveLength(2);
    s.close();
  });
});

describe("forget --repo", () => {
  const dec = (id: string, repo?: string): Decision => ({
    id, userId: "local", timestamp: "2026-03-01T10:00:00Z", source: "live", type: "scope",
    context: { stack: [], phase: "unknown", ...(repo ? { repo } : {}) }, options: [], outcome: { status: "pending" },
  });
  const rule = (id: string, scope: Rule["scope"]): Rule => ({
    id, text: `rule ${id}`, decisionType: "scope", scope, timesSeen: 2, strength: "weak",
    lastSeen: "2026-01-01T00:00:00Z", sourceDecisionIds: [], confirmedByUser: false, active: true,
  });
  function seed(): void {
    t = tempHome();
    const store = openStore(t.env.dbPath);
    for (const d of [dec("t1", "demo-repo"), dec("t2", "demo-repo"), dec("t3", "demo-repo"), dec("o1", "other"), dec("n1")]) store.upsertDecision(d);
    store.upsertRule(rule("rt1", { kind: "repo", repo: "demo-repo" }));
    store.upsertRule(rule("rt2", { kind: "repo_phase", repo: "demo-repo", phase: "build" as never }));
    store.upsertRule(rule("ro1", { kind: "repo", repo: "other" }));
    store.upsertRule(rule("rg1", { kind: "global" }));
    store.close();
  }
  const left = (): { decisions: string[]; rules: string[] } => {
    const store = openStore(t.env.dbPath);
    const out = { decisions: store.listDecisions().map((d) => d.id).sort(), rules: store.listRules().map((r) => r.id).sort() };
    store.close();
    return out;
  };

  it("shows the counts, then deletes only that repo's decisions and repo-scoped rules", async () => {
    seed();
    const io = scriptedPrompter(["y"]);
    const r = await forgetRepo(t.env, io, "demo-repo");
    const shown = io.out.join("\n");
    expect(shown).toContain("3 decision records");
    expect(shown).toContain("2 rules scoped to this repo");
    expect(r).toMatchObject({ deleted: true, decisions: 3, rules: 2 });
    expect(left()).toEqual({ decisions: ["n1", "o1"], rules: ["rg1", "ro1"] });
  });

  it("changes nothing when the answer is no or input is closed", async () => {
    seed();
    for (const answers of [["n"], [""], []]) {
      const r = await forgetRepo(t.env, scriptedPrompter(answers), "demo-repo");
      expect(r.deleted).toBe(false);
      expect(r.lines.join("\n")).toContain("Cancelled");
    }
    expect(left().decisions).toHaveLength(5);
    expect(left().rules).toHaveLength(4);
  });

  it("--yes skips the question but still prints the count", async () => {
    seed();
    const io = scriptedPrompter([]);
    const r = await forgetRepo(t.env, io, "demo-repo", { yes: true });
    expect(r.deleted).toBe(true);
    expect(io.out.join("\n")).toContain("3 decision records");
    expect(left().decisions).toEqual(["n1", "o1"]);
  });

  it("an unknown repo deletes nothing, never asks, and lists the repos that exist", async () => {
    seed();
    const io = scriptedPrompter(["y"]);
    const r = await forgetRepo(t.env, io, "tal");
    expect(r.deleted).toBe(false);
    expect(io.out.join("\n")).not.toContain("permanently delete");
    expect(r.lines.join("\n")).toContain("demo-repo  (3)");
    expect(left().decisions).toHaveLength(5);
  });

  it("handles a missing name and a missing database", async () => {
    t = tempHome();
    expect((await forgetRepo(t.env, scriptedPrompter([]), "")).lines.join("")).toContain("Usage");
    expect((await forgetRepo(t.env, scriptedPrompter([]), "demo-repo")).lines.join("")).toContain("Nothing learned yet");
  });
});
