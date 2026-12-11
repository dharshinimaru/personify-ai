import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scriptedPrompter } from "../../src/cli/io.js";
import { reviewCommand } from "../../src/cli/v3Cmds.js";
import { settingsCommand } from "../../src/cli/settingsCmd.js";
import { modeOf, readRecords } from "../../src/daemon/autoAnswer.js";
import type { Notifier } from "../../src/daemon/escalate.js";
import { handleEvent, sureEnough } from "../../src/daemon/server.js";
import type { Store } from "../../src/daemon/store.js";
import { autoTurnOn, ensureInstalled, meets, recentNews } from "../../src/ui/autoOn.js";
import { homeLines } from "../../src/ui/home.js";
import { kindRows } from "../../src/ui/kinds.js";
import { announceKinds } from "../../src/ui/notify.js";
import { markPaused } from "../../src/ui/paused.js";
import { teachSession } from "../../src/ui/review.js";
import { switchCommand } from "../../src/ui/switch.js";
import { calibrated, DAY3, INIT_AT, isCapped, reliability, setAutoOn, suggestFlag, VERY_SURE } from "../../src/v3/autonomy.js";
import type { DecisionKind } from "../../src/v3/taxonomy.js";
import { v3Mode } from "../../src/v3/trust.js";
import { tempHome } from "../cli/helpers.js";
import { calls, setUp } from "./seed.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

const HOUR = 3_600_000;
const INIT = new Date(2026, 0, 10, 9, 0);
const after = (hours: number): Date => new Date(INIT.getTime() + hours * HOUR);

function recorder(): { notes: string[]; notifier: Notifier } {
  const notes: string[] = [];
  const ok = async () => ({ ok: true }) as Awaited<ReturnType<Notifier["desktop"]>>;
  return { notes, notifier: { desktop: (_t, m) => (notes.push(m), ok()), slack: ok } };
}

function start(): Store {
  t = tempHome();
  const store = setUp(t.env);
  store.setKv(INIT_AT, INIT.toISOString());
  return store;
}

/** `pattern`: one character per checked example, oldest first. "y" = it guessed right. */
function examples(store: Store, kind: DecisionKind, pattern: string, from = 0): void {
  [...pattern].forEach((c, i) => {
    store.upsertV3({ id: `${kind}-x${from + i}`, kind, repo: "app", ts: new Date(Date.UTC(2026, 0, 3, 0, from + i)).toISOString(), context: "ran: x", features: {}, options: ["proceed", "check"], choice: c === "y" ? "check" : "proceed", source: "review", weight: 3, pCheck: 0.97 });
  });
}

const row = (store: Store, ui: string) => kindRows(store, t.env.personifyDir).find((r) => r.ui === ui)!;
const look = (store: Store, hours: number) => autoTurnOn(store, t.env.personifyDir, after(hours)).map((n) => n.text);
const home = async (now: Date): Promise<string> =>
  (await homeLines(t.env, { daemon: { isUp: async () => true, start: async () => ({ started: true }), stop: async () => ({ stopped: true }) }, probe: async () => ({ kind: "ready" }) as never, now: () => now, all: true })).join("\n");

describe("turning on when ready", () => {
  it("switches it on, says so once, and shows it on the home screen for a day", async () => {
    const store = start();
    calls(store, "naming", 33, 31);
    const { notes, notifier } = recorder();
    announceKinds(store, t.env.personifyDir, notifier, after(1));
    announceKinds(store, t.env.personifyDir, notifier, after(2));
    expect(notes).toEqual(["Naming is on: right 31 of 33. Turn off: personify off naming"]);
    expect(v3Mode(store, "naming")).toBe("auto");
    expect(row(store, "naming")).toMatchObject({ state: "On", suggests: false });
    expect(await home(after(2))).toContain("New: Naming is on: right 31 of 33. Turn off: personify off naming");
    expect(recentNews(store, after(26))).toEqual([]);
    expect(await home(after(26))).not.toContain("New:");
    store.close();
  });

  it("auto-on off keeps it waiting for you", () => {
    const store = start();
    calls(store, "naming", 33, 31);
    expect(settingsCommand(["auto-on", "off"], t.env).lines[0]).toContain("auto-on  off");
    const { notes, notifier } = recorder();
    announceKinds(store, t.env.personifyDir, notifier, after(100));
    expect(notes).toEqual(["Naming is ready: right 31 of 33. Turn on: personify on naming"]);
    expect(row(store, "naming").state).toBe("Ready");
    expect(settingsCommand([], t.env).lines[0]).toContain("auto-on  off");
    expect(settingsCommand(["auto-on", "maybe"], t.env).code).toBe(1);
    store.close();
  });

  it("your `off` sticks; `on` forgets it", () => {
    const store = start();
    calls(store, "naming", 33, 31);
    look(store, 1);
    switchCommand("off", ["naming"], t.env);
    expect(look(store, 50)).toEqual([]);
    expect(row(store, "naming").state).toBe("Ready");
    expect(switchCommand("on", ["naming"], t.env).code).toBe(0);
    switchCommand("off", ["all"], t.env);
    expect(look(store, 80)).toEqual([]);
    store.close();
  });

  it("never turns risk on, or a kind your red lines cover", () => {
    const store = start();
    calls(store, "risk", 40);
    calls(store, "dependency", 40);
    const settings = store.getSettings()!;
    store.saveSettings({ ...settings, redLines: [...settings.redLines, { kind: "action", action: "add_dependency" }] });
    const { notes, notifier } = recorder();
    announceKinds(store, t.env.personifyDir, notifier, after(100));
    expect(v3Mode(store, "risk")).toBe("shadow");
    expect(v3Mode(store, "dependency")).toBe("shadow");
    // Risk stays yours; dependencies is announced for you to turn on.
    expect(notes.filter((n) => n.includes("ready"))).toEqual([expect.stringContaining("Dependencies is ready")]);
    store.close();
  });

  it("leaves a kind alone for a day after you reversed it", () => {
    const store = start();
    calls(store, "naming", 33, 31);
    markPaused(store, "naming", "you reversed something it did", after(0));
    expect(look(store, 23)).toEqual([]);
    expect(look(store, 25)).toHaveLength(1);
    store.close();
  });

  it("happens at the end of a session", async () => {
    const store = start();
    calls(store, "naming", 33, 31);
    const { notes, notifier } = recorder();
    await handleEvent({ agent: "claude_code", nativeEvent: "SessionEnd", payload: { session_id: "s", cwd: t.home, hook_event_name: "SessionEnd" } } as never, store, { notifier, optOutDir: t.env.personifyDir, now: () => after(1) });
    expect(notes).toEqual(["Naming is on: right 31 of 33. Turn off: personify off naming"]);
    store.close();
  });
});

describe("day 3: suggests only", () => {
  it("uses the numbers it says it does", () => {
    expect(DAY3).toMatchObject({ startMs: 72 * HOUR, repeatMs: 24 * HOUR, minChecked: 15, minActed: 5, minPrecision: 0.85, cleanTail: 5, pauseMisses: 2 });
  });

  it("does nothing before 72 hours", () => {
    const store = start();
    examples(store, "scope", "y".repeat(16));
    expect(look(store, 71)).toEqual([]);
    expect(row(store, "scope")).toMatchObject({ state: "Learning", suggests: false });
    store.close();
  });

  it("turns on a good enough kind at 72 hours, as suggests only", async () => {
    const store = start();
    examples(store, "scope", "nyyyyyyyyyyyyyyy"); // 15 of 16, the miss long ago
    expect(look(store, 72)).toEqual(["Scope is on (suggests only): right 15 of 16. Turn off: personify off scope"]);
    expect(row(store, "scope")).toMatchObject({ state: "On", suggests: true, detail: "right 15 of 16" });
    // Not the full mode: nothing that answers or sends back can see it.
    expect(v3Mode(store, "scope")).toBe("shadow");
    const screen = await home(after(73));
    expect(screen).toContain("Personify · Suggesting on 1 kind");
    expect(screen).toContain("On (suggests only): right 15 of 16");
    expect(switchCommand("on", ["scope"], t.env).lines[0]).toBe("Scope is on (suggests only). It turns fully on once it's proven.");
    expect(switchCommand("off", ["scope"], t.env).lines[0]).toContain("Off: Scope");
    expect(row(store, "scope")).toMatchObject({ state: "Learning", suggests: false });
    expect(look(store, 200)).toEqual([]);
    store.close();
  });

  it.each([
    ["under 85%", "nnnyyyyyyyyyyyyyy", "Scope: right 14 of 17, not good enough to suggest yet."],
    ["a miss in the last 5", "yyyyyyyyyyyyyyyny", "Scope: right 16 of 17, but missed one lately: not suggesting yet."],
  ])("stays learning and says why: %s", async (_why, pattern, line) => {
    const store = start();
    examples(store, "scope", pattern);
    expect(look(store, 72)).toEqual([]);
    expect(row(store, "scope")).toMatchObject({ state: "Learning" });
    expect(await home(after(73))).toContain(line);
    expect(await home(after(1))).not.toContain(line);
    store.close();
  });

  /** Past decisions from your sessions, not yet checked. */
  function past(store: Store, kind: DecisionKind, n: number): void {
    for (let i = 0; i < n; i++) store.upsertV3({ id: `h:${kind}-${i}`, kind, repo: "app", ts: new Date(Date.UTC(2026, 0, 1, i)).toISOString(), context: `ran: past step ${i}`, features: {}, options: ["proceed", "check"], choice: i % 3 ? "proceed" : "check", source: "history", weight: 1 });
  }

  it("asks once for the examples a kind lacks, one kind a day", () => {
    const store = start();
    examples(store, "done", "y".repeat(6));
    past(store, "done", 12);
    past(store, "docs", 20);
    expect(look(store, 72)).toEqual(["Done check needs 9 more examples to start helping. 2 minutes: personify review --teach done"]);
    expect(look(store, 96)).toEqual(["Docs need 15 more examples to start helping. 2 minutes: personify review --teach docs"]);
    expect(look(store, 120)).toEqual([]);
    expect(row(store, "done").state).toBe("Learning");
    store.close();
  });

  it("doesn't ask when your history hasn't the cards", () => {
    const store = start();
    past(store, "docs", 14);
    expect(look(store, 72)).toEqual([]);
    store.close();
  });

  it("never asks for or turns on prompts-style suggestions, or risk", () => {
    const store = start();
    examples(store, "ask_or_proceed", "y".repeat(16));
    examples(store, "risk", "y".repeat(16));
    expect(look(store, 72).join("\n")).not.toMatch(/Permission prompts|Risk/);
    expect(row(store, "prompts").state).toBe("Learning");
    expect(row(store, "risk").state).toBe("Learning");
    store.close();
  });

  it("looks again every 24 hours, not in between", () => {
    const store = start();
    examples(store, "scope", "y".repeat(10));
    look(store, 72);
    examples(store, "scope", "y".repeat(8), 10);
    expect(look(store, 95)).toEqual([]);
    expect(look(store, 96)[0]).toContain("Scope is on (suggests only)");
    store.close();
  });

  it("pauses when it stops being good enough", () => {
    const store = start();
    examples(store, "scope", "y".repeat(16));
    look(store, 72);
    examples(store, "scope", "nn", 16);
    look(store, 73);
    expect(suggestFlag(store, "v3:scope")).toBe(false);
    expect(row(store, "scope").state).toBe("Paused");
    store.close();
  });

  it("moves to fully on when it passes the Ready checks", () => {
    const store = start();
    examples(store, "scope", "y".repeat(16));
    look(store, 72);
    examples(store, "scope", "y".repeat(20), 16);
    expect(look(store, 80)).toEqual(["Scope is on: right 36 of 36. Turn off: personify off scope"]);
    expect(row(store, "scope")).toMatchObject({ state: "On", suggests: false });
    expect(suggestFlag(store, "v3:scope")).toBe(false);
    store.close();
  });

  it("auto-on off: no suggesting either", () => {
    const store = start();
    examples(store, "scope", "y".repeat(16));
    setAutoOn(store, false);
    expect(look(store, 100)).toEqual([]);
    expect(row(store, "scope").state).toBe("Learning");
    store.close();
  });

  it("counts day 3 from the first time it sees an older install, and keeps what you had turned off", () => {
    t = tempHome();
    const store = setUp(t.env);
    store.setBehaviourMode("v3:naming", "", "shadow"); // was on, switched off
    ensureInstalled(store, INIT);
    ensureInstalled(store, after(50));
    expect(store.getKv(INIT_AT)).toBe(INIT.toISOString());
    calls(store, "naming", 40);
    expect(look(store, 100)).toEqual([]);
    expect(row(store, "naming").state).toBe("Ready");
    store.close();
  });

  it("needs enough that it would have acted on", () => {
    const part = (checked: number, acted: number, right: number, misses = 0) => ({ suggest: { checked, acted, right, misses } }) as never;
    expect(meets(part(15, 5, 5))).toBe(true);
    expect(meets(part(14, 14, 14))).toBe(false);
    expect(meets(part(15, 4, 4))).toBe(false);
    expect(meets(part(20, 20, 17))).toBe(true);
    expect(meets(part(20, 20, 16))).toBe(false);
    expect(meets(part(20, 20, 19, 1))).toBe(false);
  });
});

describe("permission prompts that fail only the calibration check", () => {
  /** 60 approved prompts all scored 0.92: right every time, but it sounds less sure than it is. */
  function prompts(): void {
    const rec = (i: number): object => ({ ts: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), type: "ask_or_proceed", tool: "Bash", p: 0.92, threshold: 0.9, outcome: "accepted", live: false, mode: "default", ...(i < 50 ? { source: "replay" } : {}) });
    writeFileSync(join(t.env.personifyDir, "permission-log.jsonl"), Array.from({ length: 60 }, (_, i) => JSON.stringify(rec(i))).join("\n") + "\n");
  }

  it("uses the numbers it says it does", () => {
    expect(VERY_SURE).toEqual({ minChecked: 50, minPrecision: 0.98, minCalibrated: 0.97, minBin: 10 });
  });

  it("are turned on at day 3, answering only the scores your answers back up", () => {
    const store = start();
    prompts();
    expect(look(store, 71)).toEqual([]);
    expect(look(store, 72)).toEqual(["Permission prompts are on, only when very sure: right 60 of 60. Turn off: personify off prompts"]);
    expect(modeOf(store, "ask_or_proceed")).toBe("auto");
    expect(isCapped(store, "claude_code", "ask_or_proceed")).toBe(true);
    expect(row(store, "prompts")).toMatchObject({ state: "On", detail: "right 60 of 60, very sure only" });
    const ok = sureEnough(store, t.env.personifyDir, "claude_code", "ask_or_proceed")!;
    expect(ok(0.92)).toBe(true);
    expect(ok(0.96)).toBe(false); // nothing scored like that yet
    expect(ok(0.5)).toBe(false);
    store.close();
  });

  it("reliability: too few in a range proves nothing", () => {
    start().close();
    prompts();
    const bins = reliability(readRecords(t.env.personifyDir), "ask_or_proceed");
    expect(calibrated(bins, 0.92)).toBe(1);
    expect(calibrated(bins, 0.94)).toBeUndefined();
  });
});

describe("review --teach", () => {
  /** A past where deploys were always checked first: the held-out guess is "ask". */
  const past = (store: Store, n: number): void => {
    for (let i = 0; i < n; i++)
      store.upsertV3({ id: `h${i}`, kind: "done", repo: "app", ts: new Date(Date.UTC(2026, 0, 2, 0, i)).toISOString(), context: `ran: npm run step-${i}`, features: {}, options: ["proceed", "check"], choice: "check", source: "history", weight: 1 });
  };

  it("deals cards from your own sessions, counts them, and starts helping", async () => {
    const store = start();
    past(store, 80);
    const io = scriptedPrompter(Array(40).fill("n"));
    const done = await teachSession(store, io, "done", { now: after(80), dir: t.env.personifyDir });
    const out = io.out.join("\n");
    expect(done).toBe(20);
    expect(out).toContain("Done check: 15 more examples needed to start helping.");
    expect(out).toContain("The agent: npm run step-79");
    expect(out).toContain("Saved. Done check: 1 of 15");
    expect(out).toMatch(/Done check is on \(suggests only\): right \d+ of \d+\. Turn off: personify off done/);
    expect(row(store, "done").suggests).toBe(true);
    // Not the same cards again.
    const again = scriptedPrompter([]);
    await teachSession(store, again, "done", { now: after(81), dir: t.env.personifyDir });
    expect(again.out.join("\n")).not.toContain("step-79\n");
    store.close();
  });

  it("skipping and quitting save nothing and say how to go on", async () => {
    const store = start();
    past(store, 30);
    const io = scriptedPrompter(["s", "huh", "q"]);
    expect(await teachSession(store, io, "done", { now: after(80), dir: t.env.personifyDir })).toBe(0);
    expect(io.out.join("\n")).toContain("Type y, n, d, s or q.");
    expect(store.listV3({ source: "review" })).toHaveLength(0);
    store.close();
  });

  it("says so when there is nothing to show, or no such kind", async () => {
    const store = start();
    store.close();
    const none = scriptedPrompter([]);
    expect(await reviewCommand(["--teach", "done", "check"], t.env, none)).toBe(0);
    expect(none.out.join("\n")).toContain("No past Done check decisions of yours to show right now.");
    const bad = scriptedPrompter([]);
    expect(await reviewCommand(["--teach", "nonsense"], t.env, bad)).toBe(1);
    expect(bad.out.join("\n")).toContain("Say which kind");
  });
});
