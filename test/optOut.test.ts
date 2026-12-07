import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeEnv } from "../src/cli/env.js";
import { pauseCommand } from "../src/cli/pauseCmd.js";
import { isOptedOut, OPT_OUT_FILE, pauseRepo, readPausedRepos } from "../src/daemon/optOut.js";
import { handleEvent } from "../src/daemon/server.js";
import { openStore } from "../src/daemon/store.js";

let root: string;
let pdir: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "personify-optout-")));
  pdir = join(root, ".personify");
  mkdirSync(pdir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function repo(name: string): string {
  const r = join(root, name);
  mkdirSync(join(r, ".git"), { recursive: true });
  mkdirSync(join(r, "src", "deep"), { recursive: true });
  return r;
}

describe("isOptedOut", () => {
  it("is false for a normal repo and for no cwd", () => {
    expect(isOptedOut(repo("a"), pdir)).toBe(false);
    expect(isOptedOut(undefined, pdir)).toBe(false);
    expect(isOptedOut("", pdir)).toBe(false);
  });

  it("honours .personify-off in the repo root, from any subdirectory", () => {
    const r = repo("a");
    writeFileSync(join(r, OPT_OUT_FILE), "");
    expect(isOptedOut(r, pdir)).toBe(true);
    expect(isOptedOut(join(r, "src", "deep"), pdir)).toBe(true);
  });

  it("does not look above the repo root, and does not leak to sibling repos", () => {
    writeFileSync(join(root, OPT_OUT_FILE), "");
    expect(isOptedOut(repo("a"), pdir)).toBe(false);
    const b = repo("b");
    writeFileSync(join(b, OPT_OUT_FILE), "");
    expect(isOptedOut(repo("c"), pdir)).toBe(false);
  });

  it("honours the pause list for the repo and its subdirectories only", () => {
    const a = repo("a");
    const ab = repo("a-b"); // prefix lookalike
    pauseRepo(pdir, a);
    expect(isOptedOut(a, pdir)).toBe(true);
    expect(isOptedOut(join(a, "src"), pdir)).toBe(true);
    expect(isOptedOut(ab, pdir)).toBe(false);
  });
});

describe("personify pause --repo", () => {
  it("records the repo once and is idempotent", () => {
    const env = makeEnv(root, 0, pdir);
    const a = repo("a");
    expect(pauseCommand(["--repo", a], env).code).toBe(0);
    expect(pauseCommand(["--repo", a], env).lines[0]).toContain("already paused");
    expect(readPausedRepos(pdir)).toEqual([a]);
  });

  it("resolves relative paths and rejects bad input without writing", () => {
    const env = makeEnv(root, 0, pdir);
    repo("a");
    expect(pauseCommand(["--repo", "a"], env, root).code).toBe(0);
    expect(pauseCommand([], env).code).toBe(1);
    expect(pauseCommand(["--repo"], env).code).toBe(1);
    expect(pauseCommand(["--repo", join(root, "missing")], env).code).toBe(1);
    expect(readPausedRepos(pdir)).toEqual([join(root, "a")]);
  });
});

describe("daemon: opted-out repo", () => {
  const payload = (cwd: string) => ({ session_id: "s1", cwd, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: "t1" });
  const calls: string[] = [];
  const engine = async () => (calls.push("engine"), { action: "allow" as const });
  const dogfood = { observe: () => void calls.push("observe") } as never;

  it("answers allow, stores nothing, never reaches the engine or dogfood", async () => {
    calls.length = 0;
    const r = repo("off");
    writeFileSync(join(r, OPT_OUT_FILE), "");
    const store = openStore(":memory:");
    const res = await handleEvent({ agent: "claude_code", nativeEvent: "PreToolUse", payload: payload(r) } as never, store, { engine: engine as never, dogfood, optOutDir: pdir });
    expect(res).toEqual({ exitCode: 0 });
    expect(store.listEventsBySession("s1")).toEqual([]);
    expect(calls).toEqual([]);
    store.close();
  });

  it("applies to Cursor events and to a paused repo; other repos still log", async () => {
    calls.length = 0;
    const paused = repo("paused");
    pauseRepo(pdir, paused);
    const on = repo("on");
    const store = openStore(":memory:");
    const deps = { engine: engine as never, optOutDir: pdir };
    const cursor = (cwd: string) => ({ agent: "cursor", nativeEvent: "beforeSubmitPrompt", payload: { conversation_id: "c1", cwd, hook_event_name: "beforeSubmitPrompt", prompt: "hi" } });
    expect(await handleEvent(cursor(paused) as never, store, deps)).toEqual({ exitCode: 0 });
    expect(await handleEvent({ agent: "claude_code", nativeEvent: "PreToolUse", payload: payload(paused) } as never, store, deps)).toEqual({ exitCode: 0 });
    expect(store.listEventsBySession("s1")).toEqual([]);
    expect(calls).toEqual([]);
    await handleEvent({ agent: "claude_code", nativeEvent: "PreToolUse", payload: payload(on) } as never, store, deps);
    expect(store.listEventsBySession("s1").length).toBe(1);
    expect(calls).toEqual(["engine"]);
    store.close();
  });
});

describe("daemon: Codex events", () => {
  const codexPayload = (cwd: string) => ({ session_id: "cx1", cwd, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: "t1" });
  const seen: string[] = [];
  const engine = async (e: { kind: string }) => (seen.push(e.kind), { action: "allow" as const });

  it("a PreToolUse event reaches the engine and is stored", async () => {
    seen.length = 0;
    const store = openStore(":memory:");
    const res = await handleEvent({ agent: "codex", nativeEvent: "PreToolUse", payload: codexPayload(repo("cx-on")) } as never, store, { engine: engine as never, optOutDir: pdir });
    expect(res).toEqual({ exitCode: 0 });
    expect(seen).toEqual(["pre_tool"]);
    expect(store.listEventsBySession("cx1").map((e) => e.kind)).toEqual(["pre_tool"]);
    store.close();
  });

  it("an opted-out repo (file or pause list) gets allow and nothing is logged", async () => {
    seen.length = 0;
    const off = repo("cx-off");
    writeFileSync(join(off, OPT_OUT_FILE), "");
    const paused = repo("cx-paused");
    pauseRepo(pdir, paused);
    const store = openStore(":memory:");
    for (const cwd of [off, paused]) {
      const res = await handleEvent({ agent: "codex", nativeEvent: "PreToolUse", payload: codexPayload(cwd) } as never, store, { engine: engine as never, optOutDir: pdir });
      expect(res).toEqual({ exitCode: 0 });
    }
    expect(seen).toEqual([]);
    expect(store.listEventsBySession("cx1")).toEqual([]);
    store.close();
  });

  it("an unknown agent still gets NOOP and is not stored", async () => {
    seen.length = 0;
    const store = openStore(":memory:");
    const res = await handleEvent({ agent: "windsurf", nativeEvent: "PreToolUse", payload: codexPayload(repo("cx-unk")) } as never, store, { engine: engine as never, optOutDir: pdir });
    expect(res).toEqual({ exitCode: 0 });
    expect(seen).toEqual([]);
    expect(store.listEventsBySession("cx1")).toEqual([]);
    store.close();
  });
});
