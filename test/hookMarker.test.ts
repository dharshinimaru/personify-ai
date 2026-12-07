import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { disconnect } from "../src/cli/disconnect.js";
import { installFor } from "../src/cli/connect.js";
import { hooksInstalled } from "../src/cli/hooksState.js";
import { describeCommand, hasMarker } from "../src/daemon/install/match.js";
import { installClaudeCodeHooks, uninstallClaudeCodeHooks } from "../src/daemon/install/claudeCode.js";
import { install as installCursor, uninstall as uninstallCursor } from "../src/daemon/install/cursor.js";
import { install as installCodex, uninstall as uninstallCodex } from "../src/daemon/install/codex.js";
import { makeEnv } from "../src/cli/env.js";

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "personify-marker-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const noDaemon = { isUp: async () => false, start: async () => ({ started: true }), stop: async () => ({ stopped: false }) };
const write = (name: string, obj: unknown): string => {
  const p = join(dir, name);
  writeFileSync(p, JSON.stringify(obj, null, 2));
  return p;
};
const HAND = "FOO_KEY=secret123 /opt/bin/personify-hook claude_code Stop --verbose";

describe("hasMarker", () => {
  it("matches personify-hook as a whole word, wherever a shell would run it", () => {
    for (const c of ["personify-hook claude_code Stop", HAND, "/usr/local/bin/personify-hook", "mytool log; personify-hook claude_code Stop", "a && personify-hook x", "a|personify-hook"]) {
      expect(hasMarker(c), c).toBe(true);
    }
  });
  it("does not match other tools or non-commands", () => {
    for (const c of ["my-personify-hook claude_code Stop", "personify-hooks run", "personify-hook-x", "echo personify-hooked", "", undefined, 3]) {
      expect(hasMarker(c), String(c)).toBe(false);
    }
  });
});

describe("describeCommand", () => {
  it("masks env values and caps length", () => {
    expect(describeCommand(HAND)).toBe("FOO_KEY=*** /opt/bin/personify-hook claude_code Stop --verbose");
    expect(describeCommand("personify-hook " + "x".repeat(300)).length).toBe(120);
  });
});

describe("Claude Code", () => {
  const edited = { hooks: { Stop: [{ hooks: [{ type: "command", command: HAND }] }], Custom: [{ hooks: [{ type: "command", command: "echo personify-hook" }] }] } };

  it("install does not duplicate a hand-edited event entry, and reports it", () => {
    const p = write("settings.json", edited);
    const r = installClaudeCodeHooks(p);
    expect(r.nonstandard?.map((f) => f.event).sort()).toEqual(["Custom", "Stop"]);
    expect(JSON.stringify(r.nonstandard)).not.toContain("secret123");
    const stop = JSON.parse(readFileSync(p, "utf8")).hooks.Stop;
    expect(stop).toHaveLength(1);
    // already-installed run still reports, without touching the file
    expect(installClaudeCodeHooks(p)).toMatchObject({ changed: false, nonstandard: expect.any(Array) });
  });

  it("uninstall removes every command containing personify-hook and reports the hand-edited ones", () => {
    const p = write("settings.json", { ...edited, model: "opus" });
    const r = uninstallClaudeCodeHooks(p);
    expect(r.changed).toBe(true);
    expect(r.removedNonstandard?.map((f) => f.event).sort()).toEqual(["Custom", "Stop"]);
    expect(r.backupPath).toBeTruthy();
    const doc = JSON.parse(readFileSync(p, "utf8"));
    expect(doc).toEqual({ model: "opus" });
  });

  it("reports nothing extra for a clean install/uninstall", () => {
    const p = join(dir, "clean.json");
    expect(installClaudeCodeHooks(p)).toEqual({ changed: true });
    expect(uninstallClaudeCodeHooks(p)).toMatchObject({ changed: true });
    expect(uninstallClaudeCodeHooks(p).removedNonstandard).toBeUndefined();
  });
});

describe("Cursor", () => {
  const edited = { version: 1, hooks: { stop: [{ command: "personify-hook claude_code stop" }, { command: "keep-me" }] } };
  it("install reports, uninstall removes and reports", () => {
    const p = write("hooks.json", edited);
    expect(installCursor(p).nonstandard?.[0]).toEqual({ event: "stop", command: "personify-hook claude_code stop" });
    const r = uninstallCursor(p);
    expect(r.removedNonstandard).toEqual([{ event: "stop", command: "personify-hook claude_code stop" }]);
    expect(JSON.parse(readFileSync(p, "utf8")).hooks).toEqual({ stop: [{ command: "keep-me" }] });
  });
});

describe("Codex", () => {
  it("install reports, uninstall removes and reports", () => {
    mkdirSync(join(dir, "codex"));
    const hooks = { hooks: { Stop: [{ hooks: [{ type: "command", command: "/usr/local/bin/personify-hook codex Stop" }] }] } };
    writeFileSync(join(dir, "codex", "hooks.json"), JSON.stringify(hooks));
    const r = installCodex(join(dir, "codex"));
    expect(r.nonstandard).toEqual([{ event: "Stop", command: "/usr/local/bin/personify-hook codex Stop" }]);
    const u = uninstallCodex(join(dir, "codex"));
    expect(u.changed).toBe(true);
    expect(u.removedNonstandard).toEqual(r.nonstandard);
    expect(JSON.stringify(JSON.parse(readFileSync(join(dir, "codex", "hooks.json"), "utf8")))).not.toContain("personify-hook");
  });
});

describe("CLI", () => {
  it("hooksInstalled sees a hand-edited cursor command", () => {
    const env = makeEnv(dir, 0, join(dir, ".personify"));
    mkdirSync(env.cursorDir);
    writeFileSync(env.cursorHooksPath, JSON.stringify({ version: 1, hooks: { stop: [{ command: "/x/personify-hook cursor stop" }] } }));
    expect(hooksInstalled(env).cursor).toBe(true);
  });

  it("disconnect names the hand-edited commands it removed", async () => {
    const env = makeEnv(dir, 0, join(dir, ".personify"));
    mkdirSync(env.claudeDir);
    writeFileSync(env.claudeSettingsPath, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: HAND }] }] } }));
    expect(installFor(env, "claude_code").ok).toBe(true);
    const r = await disconnect(env, noDaemon);
    const text = r.lines.join("\n");
    expect(text).toContain("hand-edited personify-hook command");
    expect(text).toContain("Stop: FOO_KEY=*** /opt/bin/personify-hook claude_code Stop --verbose");
    expect(text).not.toContain("secret123");
    expect(readFileSync(env.claudeSettingsPath, "utf8")).not.toContain("personify-hook");
  });
});
