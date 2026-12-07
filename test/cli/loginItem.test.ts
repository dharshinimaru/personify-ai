import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { connectStep } from "../../src/cli/connect.js";
import type { DaemonControl } from "../../src/cli/daemonControl.js";
import { disconnect } from "../../src/cli/disconnect.js";
import { scriptedPrompter } from "../../src/cli/io.js";
import { disableLoginItem, enableLoginItem, plistPathFor, startsAtLogin, UNSUPPORTED_LINE, type LoginItemDeps } from "../../src/cli/loginItem.js";
import { statusLines } from "../../src/cli/status.js";
import { tempHome } from "./helpers.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

const daemon = (log: string[]): DaemonControl => ({
  async isUp() { return true; },
  async start() { log.push("start"); return { started: false, alreadyRunning: true }; },
  async stop() { log.push("stop"); return { stopped: true }; },
});

function runner(fail: string[] = []) {
  const calls: string[][] = [];
  const deps: LoginItemDeps = {
    platform: "darwin",
    uid: 501,
    run: (args) => {
      calls.push(args);
      return { code: fail.includes(args[0]!) ? 1 : 0 };
    },
  };
  return { deps, calls };
}
const only = { claude_code: true, cursor: false, codex: false };

function seedClaude(): void {
  mkdirSync(t.env.claudeDir, { recursive: true });
  writeFileSync(t.env.claudeSettingsPath, "{}");
}

describe("start at login", () => {
  it("writes the plist under the temp HOME and loads it with bootstrap", () => {
    t = tempHome();
    const { deps, calls } = runner();
    const r = enableLoginItem(t.env, deps);
    expect(r.ok).toBe(true);
    const path = plistPathFor(t.env);
    expect(path).toBe(`${t.home}/Library/LaunchAgents/dev.personify.daemon.plist`);
    const text = readFileSync(path, "utf8");
    expect(text).toContain("<string>dev.personify.daemon</string>");
    expect(text).toContain("RunAtLoad");
    expect(calls.at(-1)).toEqual(["bootstrap", "gui/501", path]);
    expect(startsAtLogin(t.env, "darwin")).toBe("yes");
  });

  it("falls back to launchctl load -w when bootstrap fails", () => {
    t = tempHome();
    const { deps, calls } = runner(["bootstrap"]);
    expect(enableLoginItem(t.env, deps).ok).toBe(true);
    expect(calls.at(-1)).toEqual(["load", "-w", plistPathFor(t.env)]);
  });

  it("removes the plist again if launchctl refuses both ways", () => {
    t = tempHome();
    const { deps } = runner(["bootstrap", "load"]);
    const r = enableLoginItem(t.env, deps);
    expect(r.ok).toBe(false);
    expect(existsSync(plistPathFor(t.env))).toBe(false);
  });

  it("disable boots out (or unloads) and deletes the plist", () => {
    t = tempHome();
    enableLoginItem(t.env, runner().deps);
    const a = runner();
    expect(disableLoginItem(t.env, a.deps).ok).toBe(true);
    expect(a.calls).toEqual([["bootout", "gui/501/dev.personify.daemon"]]);
    expect(existsSync(plistPathFor(t.env))).toBe(false);

    enableLoginItem(t.env, runner().deps);
    const b = runner(["bootout"]);
    disableLoginItem(t.env, b.deps);
    expect(b.calls.map((c) => c[0])).toEqual(["bootout", "unload"]);
    expect(startsAtLogin(t.env, "darwin")).toBe("no");
  });

  it("other systems: prints a line, writes nothing, runs nothing", () => {
    t = tempHome();
    const { deps, calls } = runner();
    const r = enableLoginItem(t.env, { ...deps, platform: "linux" });
    expect(r).toEqual({ ok: false, message: UNSUPPORTED_LINE });
    expect(calls).toEqual([]);
    expect(existsSync(dirname(plistPathFor(t.env)))).toBe(false);
    expect(startsAtLogin(t.env, "win32")).toBe("unsupported");
  });
});

describe("connect, disconnect, status", () => {
  it("init's connect step asks (default yes) and enables it", async () => {
    t = tempHome();
    seedClaude();
    const { deps, calls } = runner();
    const io = scriptedPrompter(["y", ""]); // install hooks; start at login: Enter = yes
    const r = await connectStep(io, t.env, only, daemon([]), "", deps);
    expect(r.loginItem).toBe("enabled");
    expect(io.out.join("\n")).toContain("Start personify when you log in? [Y/n]");
    expect(calls.map((c) => c[0])).toEqual(["bootout", "bootstrap"]);
  });

  it("declining writes nothing; other systems skip the question", async () => {
    t = tempHome();
    seedClaude();
    const a = runner();
    expect((await connectStep(scriptedPrompter(["y", "n"]), t.env, only, daemon([]), "", a.deps)).loginItem).toBe("declined");
    expect(existsSync(plistPathFor(t.env))).toBe(false);
    const io = scriptedPrompter(["y"]);
    const r = await connectStep(io, t.env, only, daemon([]), "", { ...a.deps, platform: "linux" });
    expect(r.loginItem).toBe("unsupported");
    expect(io.out.join("\n")).toContain("isn't supported on this system yet");
  });

  it("disconnect unloads and deletes it before stopping the daemon", async () => {
    t = tempHome();
    enableLoginItem(t.env, runner().deps);
    const log: string[] = [];
    const a = runner();
    const d: DaemonControl = { ...daemon(log), async stop() { log.push(`stop:${existsSync(plistPathFor(t.env))}`); return { stopped: true }; } };
    const r = await disconnect(t.env, d, a.deps);
    expect(r.failures).toBe(0);
    expect(log).toEqual(["stop:false"]);
    expect(a.calls[0]).toEqual(["bootout", "gui/501/dev.personify.daemon"]);
    expect(existsSync(plistPathFor(t.env))).toBe(false);
  });

  it("status shows Starts at login yes / no", async () => {
    t = tempHome();
    const down: DaemonControl = { isUp: async () => false, start: async () => ({ started: false }), stop: async () => ({ stopped: false }) };
    if (process.platform !== "darwin") return;
    expect((await statusLines(t.env, down)).join("\n")).toMatch(/Starts at login\s+no/);
    enableLoginItem(t.env, runner().deps);
    expect((await statusLines(t.env, down)).join("\n")).toMatch(/Starts at login\s+yes/);
  });
});
