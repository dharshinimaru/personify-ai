import { mkdirSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonControl } from "../../src/cli/daemonControl.js";
import { installFor } from "../../src/cli/connect.js";
import type { LocalStatus } from "../../src/engine/localLlm.js";
import { CONNECTED_KEY, homeLines, type HomeDeps } from "../../src/ui/home.js";
import { markPaused } from "../../src/ui/paused.js";
import { styleFor } from "../../src/ui/style.js";
import { tempHome } from "../cli/helpers.js";
import { calls, readyPrompts, setUp } from "./seed.js";
import { day, NOW } from "./seedDay.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

const daemon = (up: boolean): DaemonControl => ({ isUp: async () => up, start: async () => ({ started: true }), stop: async () => ({ stopped: true }) });
const ready = async (): Promise<LocalStatus> => ({ kind: "ready", url: "http://127.0.0.1:11434", model: "m" });
const deps = (over: Partial<HomeDeps> = {}): HomeDeps => ({ daemon: daemon(true), probe: ready, now: () => NOW, ...over });

function connect(): void {
  for (const dir of [t.env.claudeDir, t.env.codexDir]) mkdirSync(dir, { recursive: true });
  for (const a of ["claude_code", "cursor", "codex"] as const) installFor(t.env, a);
}
const screen = async (over: Partial<HomeDeps> = {}): Promise<string> => (await homeLines(t.env, deps(over))).join("\n");
const fits = (out: string): void => {
  const lines = out.split("\n");
  expect(lines.length).toBeLessThanOrEqual(25);
  for (const l of lines) expect(l.length, l).toBeLessThanOrEqual(80);
};

describe("home screen", () => {
  it("before init", async () => {
    t = tempHome();
    const out = await screen();
    fits(out);
    expect(out).toMatchSnapshot();
  });

  it("empty: set up, nothing seen yet", async () => {
    t = tempHome();
    connect();
    setUp(t.env).close();
    const out = await screen();
    fits(out);
    expect(out).toMatchSnapshot();
  });

  it("learning: today's calls, and how far each kind is", async () => {
    t = tempHome();
    connect();
    const store = setUp(t.env);
    day(store);
    calls(store, "done", 9);
    calls(store, "naming", 3);
    store.close();
    const out = await screen();
    fits(out);
    expect(out).toContain("Held 1 of your red lines (force push)");
    expect(out).toContain("Would have steered 2 times; you agreed with 1 of them");
    expect(out).toContain("Sent work back 1 time");
    expect(out.match(/Nothing changes for your agent\./g)).toHaveLength(1);
    expect(out).toMatchSnapshot();
  });

  it("ready: says what to type", async () => {
    t = tempHome();
    connect();
    const store = setUp(t.env);
    readyPrompts(t.env);
    calls(store, "naming", 40, 38);
    store.close();
    const out = await screen();
    fits(out);
    expect(out).toContain("personify on prompts");
    expect(out).toContain("personify on naming");
    expect(out).toMatchSnapshot();
  });

  it("drift: one warning at the top with the fix", async () => {
    t = tempHome();
    connect();
    const store = setUp(t.env);
    markPaused(store, "done", "you undid a change it sent back");
    store.close();
    const out = await screen();
    fits(out);
    expect(out.split("\n")[1]).toMatch(/^! Done check paused.*Fix: personify review$/);
    expect(out).toContain("Paused");
    expect(out).toMatchSnapshot();
  });

  it("warns once, most pressing first: no agent, service down, agent gone, model down", async () => {
    t = tempHome();
    const store = setUp(t.env);
    store.setKv(CONNECTED_KEY, JSON.stringify(["claude_code", "cursor"]));
    store.close();
    expect((await screen()).match(/^! .*$/gm)).toEqual(["! No agent is connected, so it isn't learning · Fix: personify init"]);
    mkdirSync(t.env.claudeDir, { recursive: true });
    installFor(t.env, "claude_code");
    expect(await screen({ daemon: daemon(false) })).toContain("! The background service is not running · Fix: personify init");
    expect(await screen()).toContain("! Cursor is no longer connected · Fix: personify init");
    installFor(t.env, "cursor");
    const down = await screen({ probe: async () => ({ kind: "no_server", url: "u", wanted: "m" }) });
    expect(down).toContain("Fix: personify dev model");
    fits(down);
  });

  it("status shows every kind", async () => {
    t = tempHome();
    connect();
    setUp(t.env).close();
    const out = await screen({ all: true });
    expect(out.match(/[█░]{10}/g)).toHaveLength(13);
    expect(out).toContain("More numbers: personify status --details");
  });

  it("colours only on a terminal without NO_COLOR", () => {
    expect(styleFor({ isTTY: true }, {}).green("x")).toContain("\u001b[32m");
    expect(styleFor({ isTTY: true }, { NO_COLOR: "1" }).green("x")).toBe("x");
    expect(styleFor({ isTTY: false }, {}).green("x")).toBe("x");
  });
});
