import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentTargets, connectStep, installFor, onPath, uninstallFor } from "../../src/cli/connect.js";
import type { DaemonControl } from "../../src/cli/daemonControl.js";
import { scriptedPrompter } from "../../src/cli/io.js";
import { isInstalled } from "../../src/daemon/install/claudeCode.js";
import { tempHome } from "./helpers.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

function fakeDaemon(log: string[], opts: { up?: boolean; fail?: boolean } = {}): DaemonControl {
  return {
    async isUp() { return !!opts.up; },
    async start() {
      log.push("start");
      if (opts.up) return { started: false, alreadyRunning: true };
      return opts.fail ? { started: false, error: "boom" } : { started: true };
    },
    async stop() { log.push("stop"); return { stopped: true }; },
  };
}

const present = { claude_code: true, cursor: true, codex: false };

function seedClaude(): string {
  mkdirSync(t.env.claudeDir, { recursive: true });
  const original = JSON.stringify({ permissions: { allow: ["Bash(ls)"] }, hooks: { Stop: [{ hooks: [{ type: "command", command: "mine" }] }] } }, null, 2);
  writeFileSync(t.env.claudeSettingsPath, original);
  return original;
}

describe("connect step", () => {
  it("modifies nothing and starts no daemon when the user declines", async () => {
    t = tempHome();
    const original = seedClaude();
    const log: string[] = [];
    const io = scriptedPrompter(["n"]);
    const r = await connectStep(io, t.env, present, fakeDaemon(log), "");
    expect(r.connected).toEqual([]);
    expect(r.declined).toEqual(["claude_code", "cursor"]);
    expect(readFileSync(t.env.claudeSettingsPath, "utf8")).toBe(original);
    expect(existsSync(t.env.cursorHooksPath)).toBe(false);
    expect(log).toEqual([]);
    expect(r.daemon).toBe("skipped");
  });

  it("Enter connects what was found; anything unknown is asked again", async () => {
    t = tempHome();
    seedClaude();
    const io = scriptedPrompter(["npm test", ""]);
    expect((await connectStep(io, t.env, present, fakeDaemon([]), "")).connected).toEqual(["claude_code", "cursor"]);
    expect(io.out.join("\n")).toContain("Claude Code ✓  Cursor ✓ found.  Connect both? [Enter = yes · c = choose]");
    expect(io.out.join("\n")).toContain("Press Enter to connect");
  });

  it("c chooses which ones", async () => {
    t = tempHome();
    seedClaude();
    const r = await connectStep(scriptedPrompter(["c", "vim", "claude"]), t.env, present, fakeDaemon([]), "");
    expect(r.connected).toEqual(["claude_code"]);
    expect(r.declined).toEqual(["cursor"]);
    expect(existsSync(t.env.cursorHooksPath)).toBe(false);
  });

  it("--yes connects every detected agent without asking", async () => {
    t = tempHome();
    seedClaude();
    const io = scriptedPrompter([]);
    const r = await connectStep(io, t.env, present, fakeDaemon([]), "", undefined, true);
    expect(r.connected).toEqual(["claude_code", "cursor"]);
    expect(io.out.join("\n")).not.toContain("Enter = yes");
  });

  it("closed stdin is No", async () => {
    t = tempHome();
    const original = seedClaude();
    await connectStep(scriptedPrompter([]), t.env, present, fakeDaemon([]), "");
    expect(readFileSync(t.env.claudeSettingsPath, "utf8")).toBe(original);
  });

  it("installs with a byte-for-byte backup, keeps user settings, starts the daemon", async () => {
    t = tempHome();
    const original = seedClaude();
    const log: string[] = [];
    const r = await connectStep(scriptedPrompter(["y"]), t.env, { claude_code: true, cursor: false, codex: false }, fakeDaemon(log), "");
    expect(r.connected).toEqual(["claude_code"]);
    expect(isInstalled(t.env.claudeSettingsPath)).toBe(true);
    const settings = JSON.parse(readFileSync(t.env.claudeSettingsPath, "utf8"));
    expect(settings.permissions.allow).toEqual(["Bash(ls)"]);
    expect(JSON.stringify(settings.hooks.Stop)).toContain("mine");
    const backups = readdirSync(dirname(t.env.claudeSettingsPath)).filter((f) => f.includes("personify-backup"));
    expect(backups).toHaveLength(1);
    expect(readFileSync(`${dirname(t.env.claudeSettingsPath)}/${backups[0]}`, "utf8")).toBe(original);
    expect(log).toEqual(["start"]);
    expect(r.daemon).toBe("started");
  });

  it("reports a malformed config without touching it and does not start the daemon", async () => {
    t = tempHome();
    mkdirSync(t.env.claudeDir, { recursive: true });
    writeFileSync(t.env.claudeSettingsPath, "{ not json");
    const log: string[] = [];
    const r = await connectStep(scriptedPrompter(["y"]), t.env, { claude_code: true, cursor: false, codex: false }, fakeDaemon(log), "");
    expect(r.failed).toHaveLength(1);
    expect(readFileSync(t.env.claudeSettingsPath, "utf8")).toBe("{ not json");
    expect(log).toEqual([]);
  });

  it("surfaces daemon failure and already-running", async () => {
    t = tempHome();
    seedClaude();
    const only = { claude_code: true, cursor: false, codex: false };
    expect((await connectStep(scriptedPrompter(["y"]), t.env, only, fakeDaemon([], { fail: true }), "")).daemon).toBe("failed");
    expect((await connectStep(scriptedPrompter(["y"]), t.env, only, fakeDaemon([], { up: true }), "")).daemon).toBe("already_running");
  });

  it("warns when personify-hook is not on PATH", async () => {
    t = tempHome();
    seedClaude();
    const io = scriptedPrompter(["y"]);
    await connectStep(io, t.env, { claude_code: true, cursor: false, codex: false }, fakeDaemon([]), "");
    expect(io.out.join("\n")).toContain('export PATH="$(npm prefix -g)/bin:$PATH"');
  });

  it("stays quiet about PATH when personify-hook is present", async () => {
    t = tempHome();
    seedClaude();
    const bin = `${t.home}/bin`;
    mkdirSync(bin);
    writeFileSync(`${bin}/personify-hook`, "#!/bin/sh\n", { mode: 0o755 });
    const io = scriptedPrompter(["n"]);
    await connectStep(io, t.env, { claude_code: true, cursor: false, codex: false }, fakeDaemon([]), bin);
    expect(io.out.join("\n")).not.toContain("npm prefix");
  });

  it("says so when no agent is installed", async () => {
    t = tempHome();
    const r = await connectStep(scriptedPrompter([]), t.env, { claude_code: false, cursor: false, codex: false }, fakeDaemon([]), "");
    expect(r.daemon).toBe("skipped");
    expect(agentTargets(t.env, { claude_code: false, cursor: false, codex: false })).toEqual([]);
  });

  it("install/uninstall round-trips for all three agents inside the temp home", () => {
    t = tempHome();
    mkdirSync(t.env.codexDir, { recursive: true });
    for (const a of ["claude_code", "cursor", "codex"] as const) {
      expect(installFor(t.env, a).ok).toBe(true);
      expect(uninstallFor(t.env, a).ok).toBe(true);
    }
    expect(isInstalled(t.env.claudeSettingsPath)).toBe(false);
    expect(readFileSync(t.env.cursorHooksPath, "utf8")).not.toContain("personify-hook");
  });

  it("onPath finds executables only", () => {
    t = tempHome();
    const bin = `${t.home}/bin`;
    mkdirSync(bin);
    writeFileSync(`${bin}/personify-hook`, "#!/bin/sh\n", { mode: 0o755 });
    expect(onPath("personify-hook", bin)).toBe(true);
    expect(onPath("nope", bin)).toBe(false);
  });
});
