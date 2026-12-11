import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { installFor } from "../../src/cli/connect.js";
import type { DaemonControl } from "../../src/cli/daemonControl.js";
import { disconnect } from "../../src/cli/disconnect.js";
import { doctorCommand } from "../../src/cli/doctorCmd.js";
import { scriptedPrompter } from "../../src/cli/io.js";
import { offerStatusLine, statusLineSetup } from "../../src/cli/statusLineCmd.js";
import { watchCommand } from "../../src/cli/watchCmd.js";
import { handleEvent } from "../../src/daemon/server.js";
import type { Store } from "../../src/daemon/store.js";
import { configureEngine, flushShadow, handle } from "../../src/engine/index.js";
import { segment, STATUS_COMMAND, statusLine } from "../../src/statusline/line.js";
import { homeLines } from "../../src/ui/home.js";
import { summaryWords } from "../../src/ui/visible.js";
import { tallyOf } from "../../src/ui/tally.js";
import { INIT_AT } from "../../src/v3/autonomy.js";
import { tempHome } from "../cli/helpers.js";
import { setUp } from "./seed.js";

let t: ReturnType<typeof tempHome>;
afterEach(async () => {
  await flushShadow();
  configureEngine(undefined);
  t?.cleanup();
});

const NOW = new Date(2026, 0, 10, 12, 0);
const up: DaemonControl = { isUp: async () => true, start: async () => ({ started: true }), stop: async () => ({ stopped: true }) };
const down: DaemonControl = { ...up, isUp: async () => false };
const ready = async () => ({ kind: "ready" }) as never;
const BANNED = /\bshadow(?:ed)?\b|\bwatching\b|\bECE\b|\bhooks?\b|\bMCP\b|\bdaemon\b|\bgates?\b|\bv3\b/i;
const plain = (text: string): void => expect(text.split("\n").filter((l) => BANNED.test(l) && !/^Watching for calls/.test(l))).toEqual([]);

function start(installed = true): { store: Store; send: (event: string, payload?: Record<string, unknown>, agent?: "claude_code" | "codex" | "cursor", at?: Date) => Promise<Record<string, any> | null>; cwd: string } {
  t = tempHome();
  const store = setUp(t.env);
  store.saveSettings({ ...store.getSettings()!, redLines: [{ kind: "action", action: "force_push" }, { kind: "action", action: "delete_files" }] });
  if (installed) store.setKv(INIT_AT, new Date(NOW.getTime() - 3_600_000).toISOString());
  configureEngine({ store, name: "Sam", deadlineMs: 200 });
  const cwd = join(t.home, "LifeQuest");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  return {
    store,
    cwd,
    async send(event, payload = {}, agent = "claude_code", at = NOW) {
      const out = await handleEvent({ agent, nativeEvent: event, payload: { session_id: "s1", cwd, hook_event_name: event, ...payload } }, store, { engine: handle, optOutDir: t.env.personifyDir, now: () => at });
      if (!out.stdout) return null;
      return out.stdout.startsWith("{") ? (JSON.parse(out.stdout) as Record<string, any>) : { text: out.stdout };
    },
  };
}

const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });

describe("the lines you see", () => {
  it("says it is on when a session starts, and keeps what the agent gets", async () => {
    const { store, send } = start();
    const out = await send("SessionStart", { source: "startup" });
    expect(out!.systemMessage).toBe("Personify is on for this session: learning how you decide · 2 red lines active.");
    expect((await send("SessionStart", { source: "compact" }))?.systemMessage).toBeUndefined();
    expect((await send("SessionStart", { source: "startup" }, "codex"))!.systemMessage).toContain("Personify is on for this session");
    expect((await send("sessionStart", {}, "cursor"))?.systemMessage).toBeUndefined();
    store.close();
  });

  it("says nothing before init", async () => {
    const { store, send } = start(false);
    expect((await send("SessionStart", { source: "startup" }))?.systemMessage).toBeUndefined();
    store.close();
  });

  it("sums up when the agent finishes, once, and again when something is held", async () => {
    const { store, send } = start();
    await send("UserPromptSubmit", { prompt: "add the journal export" });
    await send("PreToolUse", bash("git status"));
    await send("PreToolUse", bash("npm test"));
    const first = (await send("Stop", { last_assistant_message: "Done." }))!.systemMessage as string;
    expect(first).toMatch(/^Personify: checked \d+ steps? · would have agreed with you \d+ of \d+ · details: personify audit$/);
    await send("PreToolUse", bash("npm run lint"));
    expect((await send("Stop", { last_assistant_message: "Done." }))?.systemMessage).toBeUndefined();
    await send("PreToolUse", bash("git push --force origin main"));
    expect((await send("Stop", { last_assistant_message: "Done." }))!.systemMessage).toContain("· held 1 ·");
    store.close();
  });

  it("words the summary for learning and for on", () => {
    const t0 = { ...tallyOf([], 23), held: 1, agreed: 22 };
    expect(summaryWords(t0, true)).toBe("Personify: checked 23 steps · agreed with you 22 · held 1 · details: personify audit");
    expect(summaryWords(t0, false)).toBe("Personify: checked 23 steps · would have agreed with you 22 of 23 · held 1 · details: personify audit");
    plain(summaryWords(t0, false));
    expect([summaryWords(t0, true), summaryWords(t0, false)]).toMatchSnapshot();
  });
});

describe("status line", () => {
  it("prints one line from the cache, fast, and nothing when the service is gone", async () => {
    const { store, send } = start();
    await send("PreToolUse", bash("git push --force origin main"));
    const input = JSON.stringify({ session_id: "s1" });
    const t0 = performance.now();
    const line = statusLine(input, t.env.personifyDir, NOW);
    expect(performance.now() - t0).toBeLessThan(50);
    expect(line).toBe("◉ Personify · learning · 1 checked · 1 held");
    expect(statusLine("not json", t.env.personifyDir, NOW)).toContain("◉ Personify");
    expect(statusLine(input, join(t.home, "nowhere"), NOW)).toBe("");
    expect(segment({ pid: 2 ** 30, on: false, day: "x", today: { checked: 1, held: 0, steered: 0, sent: 0 }, sessions: {} }, "s1")).toBe("");
    expect(segment({ pid: process.pid, on: true, day: "x", today: { checked: 0, held: 0, steered: 0, sent: 0 }, sessions: { a: { checked: 5, held: 0, steered: 2, sent: 0 } } }, "a")).toBe("◉ Personify · on · steered 2");
    store.close();
  });

  const settings = (): Record<string, any> => JSON.parse(readFileSync(t.env.claudeSettingsPath, "utf8")) as Record<string, any>;
  const write = (o: Record<string, unknown>): void => {
    mkdirSync(t.env.claudeDir, { recursive: true });
    writeFileSync(t.env.claudeSettingsPath, JSON.stringify(o));
  };

  it("is offered with yes as the default when you have none; closed input is no", async () => {
    t = tempHome();
    write({ model: "x" });
    await offerStatusLine(scriptedPrompter([]), t.env, false);
    expect(settings().statusLine).toBeUndefined();
    await offerStatusLine(scriptedPrompter([""]), t.env, false);
    expect(settings()).toMatchObject({ model: "x", statusLine: { type: "command", command: STATUS_COMMAND } });
    await disconnect(t.env, down);
    expect(settings().statusLine).toBeUndefined();
  });

  it("never replaces yours without asking, runs it first when added to, and puts it back", async () => {
    t = tempHome();
    const mine = { type: "command", command: "echo my-branch", padding: 1 };
    write({ statusLine: mine });
    for (const [answers, yes] of [[[""], false], [[], true], [["n"], false]] as const) {
      await offerStatusLine(scriptedPrompter([...answers]), t.env, yes);
      expect(settings().statusLine).toEqual(mine);
    }
    await offerStatusLine(scriptedPrompter(["y"]), t.env, false);
    expect(settings().statusLine).toEqual({ ...mine, command: STATUS_COMMAND });
    expect(statusLine("{}", t.env.personifyDir)).toBe("my-branch");
    await disconnect(t.env, down);
    expect(settings().statusLine).toEqual(mine);
    expect(statusLineSetup(["add"], t.env).code).toBe(0);
    expect(statusLineSetup(["off"], t.env).lines.join()).toContain("Your own status line is back.");
    expect(settings().statusLine).toEqual(mine);
  });

  it("leaves a settings file it can't read alone", () => {
    t = tempHome();
    mkdirSync(t.env.claudeDir, { recursive: true });
    writeFileSync(t.env.claudeSettingsPath, "{ nope");
    expect(statusLineSetup(["add"], t.env).code).toBe(1);
    expect(readFileSync(t.env.claudeSettingsPath, "utf8")).toBe("{ nope");
  });
});

describe("watch, doctor and the home line", () => {
  it("watch shows each call on one line", async () => {
    const { store, send } = start();
    await send("PreToolUse", bash("git push --force origin main"));
    store.close();
    const out: string[] = [];
    await watchCommand(t.env, { once: true, print: (l) => out.push(l), now: new Date() });
    expect(out.join("\n")).toMatch(/\d\d:\d\d {2}Claude Code · LifeQuest {2}git push --force origin main +→ held/);
    expect(out.every((l) => l.length <= 80)).toBe(true);
    expect(out.map((l) => l.replace(/^\d\d:\d\d/, "hh:mm"))).toMatchSnapshot();
    plain(out.join("\n"));
  });

  it("watch keeps going until told to stop, printing new calls once", async () => {
    const { store, send } = start();
    const out: string[] = [];
    let stop = (): void => undefined;
    const done = watchCommand(t.env, { print: (l) => out.push(l), until: new Promise<void>((r) => (stop = r)), now: new Date() });
    await send("PreToolUse", bash("git push --force origin main"));
    await new Promise((r) => setTimeout(r, 1600));
    stop();
    await done;
    expect(out.filter((l) => l.includes("→ held"))).toHaveLength(1);
    store.close();
  });

  it("doctor ticks what works and gives one fix for what doesn't", async () => {
    t = tempHome();
    mkdirSync(t.env.claudeDir, { recursive: true });
    const bad = await doctorCommand(t.env, { daemon: down, probe: async () => ({ kind: "no_server" }) as never, pathVar: "", now: () => NOW });
    expect(bad.code).toBe(1);
    const text = bad.lines.join("\n");
    expect(bad.lines).toMatchSnapshot();
    expect(text).toContain("✗ Claude Code is not connected");
    expect(text).toContain("✗ The background service is not answering");
    expect(text).toContain("✗ Last call: never");
    expect(bad.lines.filter((l) => l.startsWith("✗")).length).toBe(bad.lines.filter((l) => l.startsWith("    Fix: ")).length);
    plain(text);

    t.cleanup();

    const again = start();
    installFor(t.env, "claude_code");
    statusLineSetup(["add"], t.env);
    await again.send("PreToolUse", bash("ls"));
    again.store.close();
    const bin = join(t.home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "personify-hook"), "#!/bin/sh\n", { mode: 0o755 });
    const good = await doctorCommand(t.env, { daemon: up, probe: ready, pathVar: bin, now: () => NOW });
    expect(good.lines.filter((l) => l.startsWith("✗"))).toEqual([]);
    expect(good.lines.at(-1)).toBe("Everything is working.");
    expect(good.lines.join("\n")).toContain("✓ Last call: just now · Claude Code · LifeQuest");
  });

  const home = async (now: Date): Promise<string[]> => homeLines(t.env, { daemon: up, probe: ready, now: () => now });

  it("home starts with when it last saw a call", async () => {
    const { store, send } = start();
    await send("PreToolUse", bash("ls"));
    store.close();
    installFor(t.env, "claude_code");
    expect((await home(new Date(NOW.getTime() + 120_000)))[0]).toBe("Last active 2 min ago · Claude Code · LifeQuest");
    expect((await home(NOW)).join("\n")).not.toContain("personify doctor");
  });

  it("home warns after a quiet day, or when sessions happen and nothing arrives", async () => {
    const { store } = start();
    store.close();
    installFor(t.env, "claude_code");
    expect((await home(new Date(NOW.getTime() + 2 * 86_400_000))).join("\n")).toContain("! Nothing seen in over a day · Fix: personify doctor");
    const project = join(t.env.claudeProjectsDir, "p");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "a.jsonl"), "{}\n");
    utimesSync(join(project, "a.jsonl"), NOW, NOW);
    const out = (await home(NOW)).join("\n");
    expect(out).toContain("Claude Code is working but its calls don't arrive · Fix: personify doctor");
    expect(out).toContain("No call seen yet.");
    plain(out);
  });
});
