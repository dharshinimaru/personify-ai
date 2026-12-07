import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { categoryOf, proposeTrust, readAgentPermissions } from "../../src/cli/agentSettings.js";
import { autoCommand } from "../../src/cli/auto.js";
import { ensureShadowMode } from "../../src/cli/init.js";
import { scriptedPrompter } from "../../src/cli/io.js";
import { trustCommand, trustStep } from "../../src/cli/trustCmd.js";
import { parseAgentRule, ruleMatches, saveNeverRules } from "../../src/daemon/agentRules.js";
import { autoCandidate } from "../../src/daemon/server.js";
import { openStore, type Store } from "../../src/daemon/store.js";
import { trustLevel } from "../../src/daemon/trust.js";
import { normalizeClaudeCode } from "../../src/daemon/normalize/claudeCode.js";
import type { SessionHistory } from "../../src/ingest/episodes.js";
import { tempHome } from "../cli/helpers.js";

const rule = (s: string, repo?: string) => parseAgentRule(s, repo)!;
const session = (repo: string, mode: string, i: number): SessionHistory => ({ sessionId: `${repo}${i}`, repo, episodes: [], userTimes: [], modes: [mode], userEditedAfterAgent: [] });
const level = (rows: ReturnType<typeof proposeTrust>, category: string, repo = "") => rows.find((r) => r.category === category && r.repo === repo)?.level;

describe("starting trust levels", () => {
  it("matches agent rules the way they read, including inside compound commands", () => {
    expect(ruleMatches(rule("Bash(git push:*)"), "Bash", { command: "npm test && git push origin main" })).toBe(true);
    expect(ruleMatches(rule("Bash(git push:*)"), "Bash", { command: "git pushd" })).toBe(false);
    expect(ruleMatches(rule("Edit(src/api/**)"), "Write", { file_path: "/work/app/src/api/a/b.ts" })).toBe(true);
    expect(ruleMatches(rule("Edit(src/api/**)"), "Write", { file_path: "/work/app/src/apix.ts" })).toBe(false);
    expect(ruleMatches(rule("Bash(ls *)", "app"), "Bash", { command: "ls -la" }, "other")).toBe(false);
  });

  it("allow means auto, ask or deny means always you, a mix stays at ask", () => {
    const allowed = categoryOf(rule("Bash(npm install:*)"))!;
    expect(allowed).toBe("library_choice");
    expect(level(proposeTrust({ allow: [rule("Bash(npm install:*)")], never: [] }), allowed)).toBe("auto");
    expect(level(proposeTrust({ allow: [], never: [rule("Bash(npm install:*)")] }), allowed)).toBe("always_me");
    expect(level(proposeTrust({ allow: [rule("Bash(npm install:*)")], never: [rule("Bash(pip install:*)")] }), allowed)).toBe("ask");
    expect(categoryOf(rule("Read(src/**)"))).toBeNull();
  });

  it("sessions run without prompts are a vote for that repo only", () => {
    const history = [0, 1, 2].map((i) => session("free", "bypassPermissions", i)).concat([0, 1, 2].map((i) => session("careful", "default", i)));
    const rows = proposeTrust({ allow: [], never: [] }, history);
    expect(level(rows, "scope", "free")).toBe("auto");
    expect(level(rows, "scope", "careful")).toBeUndefined();
    expect(level(rows, "scope")).toBe("ask");
  });

  it("reads only the permission lists from each agent", () => {
    const t = tempHome();
    try {
      const repo = join(t.home, "app");
      for (const d of [t.env.claudeDir, t.env.cursorDir, t.env.codexDir, join(repo, ".claude")]) mkdirSync(d, { recursive: true });
      writeFileSync(t.env.claudeSettingsPath, JSON.stringify({ permissions: { allow: ["Bash(npm test:*)"], deny: ["Bash(git push:*)"] } }));
      writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({ permissions: { ask: ["Edit(infra/**)"] } }));
      writeFileSync(join(t.env.cursorDir, "cli-config.json"), JSON.stringify({ permissions: { allow: ["Shell(ls)"] } }));
      writeFileSync(join(t.env.codexDir, "config.toml"), 'approval_policy = "never"\n');
      const p = readAgentPermissions(t.env, [repo], null);
      expect(p.allow.map((r) => r.tool)).toEqual(["Bash", "Bash"]);
      expect(p.never).toEqual([{ tool: "Bash", spec: "git push:*" }, { tool: "Edit", spec: "infra/**", repo: "app" }]);
      expect(p.codexPolicy).toBe("never");
    } finally {
      t.cleanup();
    }
  });

  it("the init dial is pre-filled, takes changes and keeps your earlier choices", async () => {
    const store = openStore(":memory:");
    const proposed = proposeTrust({ allow: [rule("Bash(npm install:*)")], never: [] });
    const io = scriptedPrompter(["nonsense", "2=me"]);
    await trustStep(io, store, proposed);
    expect(io.out.join("\n")).toMatch(/package and library commands +auto {2}\(from your agent settings\)/);
    expect(trustLevel(store, "library_choice")).toBe("auto");
    expect(trustLevel(store, "scope")).toBe("always_me");
    expect(trustLevel(store, "destructive")).toBe("always_me");
    await trustStep(scriptedPrompter([""]), store, proposed);
    expect(trustLevel(store, "scope")).toBe("always_me");
    store.close();
  });
});

describe("trust in answering permissions", () => {
  const dogfood = {} as never;
  const prompt = (command: string) => {
    const payload = { session_id: "s", cwd: "/work/app", tool_name: "Bash", tool_input: { command } };
    return { event: normalizeClaudeCode("PermissionRequest", payload)!, payload };
  };
  const candidate = (store: Store, command: string) => {
    const p = prompt(command);
    return autoCandidate(p.event, p.payload, store, { dogfood });
  };

  it("never answers an action your settings ask about, or a category set to you", () => {
    const store = openStore(":memory:");
    ensureShadowMode(store);
    store.upsertAutonomy({ decisionType: "ask_or_proceed", mode: "auto", sampleSize: 0 });
    expect(candidate(store, "git status")).toBe("ask_or_proceed");
    saveNeverRules(store, [rule("Bash(git status:*)")]);
    expect(candidate(store, "git status")).toBeNull();
    saveNeverRules(store, []);
    store.setTrust({ category: "ask_or_proceed", repo: "app", level: "always_me", source: "user" });
    expect(candidate(store, "git status")).toBeNull();
    store.close();
  });

  it("can be on for one repo only", () => {
    const store = openStore(":memory:");
    ensureShadowMode(store);
    expect(candidate(store, "git status")).toBeNull();
    store.setBehaviourMode("permission:ask_or_proceed", "app", "auto");
    expect(candidate(store, "git status")).toBe("ask_or_proceed");
    store.close();
  });

  it("promotes per repo from that repo's answers, with the lower bar where you set auto", () => {
    const t = tempHome();
    try {
      const store = openStore(t.env.dbPath);
      ensureShadowMode(store);
      store.close();
      const rec = (i: number) => ({ ts: `2026-03-01T10:${String(i).padStart(2, "0")}:00Z`, type: "ask_or_proceed", tool: "Bash", p: 0.95, threshold: 0.9, outcome: "accepted", live: false, mode: "default", repo: "app" });
      writeFileSync(join(t.env.personifyDir, "permission-log.jsonl"), Array.from({ length: 30 }, (_, i) => JSON.stringify(rec(i))).join("\n") + "\n");
      expect(autoCommand(["on", "ask_or_proceed", "--repo", "app"], t.env).code).toBe(1);
      expect(trustCommand(["ask_or_proceed", "auto"], t.env).code).toBe(0);
      expect(autoCommand(["on", "ask_or_proceed", "--repo", "other"], t.env).code).toBe(1);
      expect(autoCommand(["on", "ask_or_proceed", "--repo", "app"], t.env).lines[0]).toContain("in app");
      expect(trustCommand(["ask_or_proceed", "me"], t.env).code).toBe(0);
      const after = openStore(t.env.dbPath);
      expect(after.listBehaviourModes().filter((m) => m.mode === "auto")).toHaveLength(0);
      after.close();
    } finally {
      t.cleanup();
    }
  });
});
