import { setAutoOn } from "../src/v3/autonomy.js";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  appendRecord,
  clearOffer,
  isUserDecision,
  logPath,
  modeOf,
  neverAutoReason,
  permissionType,
  PROMOTION,
  promotionStatus,
  readRecords,
  setMode,
  takeNewOffers,
  type PermissionRecord,
} from "../src/daemon/autoAnswer.js";
import { Dogfood, type DogfoodClient } from "../src/daemon/dogfood.js";
import { handleEvent, onPermissionRecord } from "../src/daemon/server.js";
import { normalizeClaudeCode } from "../src/daemon/normalize/claudeCode.js";
import { formatClaudeCode } from "../src/daemon/format/claudeCode.js";
import { openStore, type Store } from "../src/daemon/store.js";
import type { Notifier } from "../src/daemon/escalate.js";
import { buildSettings, ensureShadowMode } from "../src/cli/init.js";
import { autoCommand, autoStatusLines } from "../src/cli/auto.js";
import { makeEnv } from "../src/cli/env.js";
import type { DecideRequest, DecideResponse, ReportOutcomeRequest } from "../src/shared/decision.js";
import type { DecisionType } from "../src/shared/schema.js";

const SID = "00000000-0000-4000-8000-000000000009";
const CWD = "/Users/someone/proj";
const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "personify-auto-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

let clock = Date.parse("2026-11-01T00:00:00Z");
function rec(over: Partial<PermissionRecord> = {}): PermissionRecord {
  clock += 1000;
  return { ts: new Date(clock).toISOString(), type: "ask_or_proceed", tool: "Bash", p: 0.97, threshold: 0.9, outcome: "accepted", live: false, mode: "default", ...over };
}
/** n shadow records: `act` of them would-act and accepted, the rest below threshold. */
function history(n: number, act: number, type: DecisionType = "ask_or_proceed"): PermissionRecord[] {
  return Array.from({ length: n }, (_, i) => rec({ type, p: i < n - act ? 0.5 : 0.97, outcome: i % 2 === 0 && i < n - act ? "rejected" : "accepted" }));
}

const ev = (native: string, payload: Record<string, unknown>) => {
  const full = { session_id: SID, cwd: CWD, hook_event_name: native, ...payload };
  return { event: normalizeClaudeCode(native, full)!, full };
};

describe("promotionStatus", () => {
  it("is not ready with too few answers", () => {
    const s = promotionStatus(history(10, 5), "ask_or_proceed");
    expect(s.ready).toBe(false);
    expect(s.missing.join(" ")).toMatch(/40 more answered prompts/);
  });

  it("is ready with enough would-act cases, all right", () => {
    const s = promotionStatus(history(60, 25), "ask_or_proceed");
    expect(s).toMatchObject({ ready: true, labelled: 60, wouldAct: 25, rightWhenActing: 25, precision: 1, recentMisses: 0 });
  });

  it("needs 90% precision", () => {
    const rs = history(60, 25);
    let flipped = 0;
    for (const r of rs) if (r.p >= r.threshold && flipped < 4 && r !== rs[rs.length - 1]) (r.outcome = "rejected"), flipped++;
    const s = promotionStatus(rs, "ask_or_proceed");
    expect(s.precision).toBeLessThan(0.9);
    expect(s.ready).toBe(false);
  });

  it("is not ready while a recent would-act case was rejected", () => {
    const rs = [...history(60, 25), rec({ outcome: "rejected" })];
    const s = promotionStatus(rs, "ask_or_proceed");
    expect(s.recentMisses).toBe(1);
    expect(s.ready).toBe(false);
  });

  it("never readies destructive actions", () => {
    const s = promotionStatus(history(80, 40, "destructive"), "destructive");
    expect(s.ready).toBe(false);
    expect(s.missing).toContain("this type always asks you");
  });

  it("ignores live records and, after an undone auto answer, needs a clean run again", () => {
    const base = history(60, 25);
    const undo = rec({ live: true, auto: true, outcome: "undone" });
    const s1 = promotionStatus([...base, undo], "ask_or_proceed");
    expect(s1.labelled).toBe(60);
    expect(s1.autoUndone).toBe(1);
    expect(s1.ready).toBe(false);
    const after = Array.from({ length: PROMOTION.cleanTail }, () => rec());
    expect(promotionStatus([...base, undo, ...after], "ask_or_proceed").ready).toBe(true);
  });
});

describe("neverAutoReason", () => {
  const perm = (tool: string, input: Record<string, unknown>) => ev("PermissionRequest", { tool_name: tool, tool_input: input }).event;
  it("allows a plain command with no red lines", () => {
    const e = perm("Bash", { command: "ls -la" });
    expect(neverAutoReason(e, permissionType(e), [])).toBeNull();
  });
  it("blocks destructive types, questions and credential access", () => {
    const rm = perm("Bash", { command: "rm -rf build" });
    expect(neverAutoReason(rm, permissionType(rm), [])).toBe("destructive");
    const q = perm("AskUserQuestion", { questions: [] });
    expect(neverAutoReason(q, "ask_or_proceed", [])).toBe("question");
    const cred = perm("Read", { file_path: "/Users/someone/.ssh/id_rsa" });
    expect(neverAutoReason(cred, "ask_or_proceed", [], { file_path: "/Users/someone/.ssh/id_rsa" })).toMatch(/^credential:/);
  });
  it("blocks the user's red lines, checked against the raw input", () => {
    const e = perm("Bash", { command: "npm install left-pad" });
    expect(neverAutoReason(e, "ask_or_proceed", [{ kind: "action", action: "add_dependency" }], { command: "npm install left-pad" })).toBe("red_line:add_dependency");
    const w = perm("Write", { file_path: `${CWD}/migrations/001.sql`, content: "x" });
    expect(neverAutoReason(w, "ask_or_proceed", [{ kind: "path", glob: "**/migrations/**" }], { file_path: `${CWD}/migrations/001.sql` })).toBe("red_line:path");
  });
});

describe("permission log and offers", () => {
  it("appends 0600 records and skips torn lines", () => {
    const d = tmp();
    appendRecord(d, rec());
    appendFileSync(logPath(d), "{not json\n");
    appendRecord(d, rec({ outcome: "rejected" }));
    expect(statSync(logPath(d)).mode & 0o777).toBe(0o600);
    expect(readRecords(d).map((r) => r.outcome)).toEqual(["accepted", "rejected"]);
    expect(readFileSync(logPath(d), "utf8")).not.toMatch(/command|path/);
  });

  it("offers a ready type once, and again after clearOffer", () => {
    const d = tmp();
    const store = openStore(":memory:");
    const rs = history(60, 25);
    expect(takeNewOffers(d, store, rs).map((s) => s.type)).toEqual(["ask_or_proceed"]);
    expect(takeNewOffers(d, store, rs)).toEqual([]);
    clearOffer(d, "ask_or_proceed");
    expect(takeNewOffers(d, store, rs)).toHaveLength(1);
    setMode(store, "ask_or_proceed", "auto");
    clearOffer(d, "ask_or_proceed");
    expect(takeNewOffers(d, store, rs)).toEqual([]); // already on
    store.close();
  });
});

function client(action: DecideResponse["action"] = "act", p = 0.97) {
  const decides: DecideRequest[] = [];
  const reports: ReportOutcomeRequest[] = [];
  let n = 0;
  const c: DogfoodClient = {
    async decide(req) {
      decides.push(req);
      return { decision_id: `dec_${++n}`, answers: { approve: { value: p } }, action: req.shadow ? "ask" : action, threshold: 0.9, why: "", latency_ms: 1, engine_version: "v0", shadow: !!req.shadow };
    },
    async reportOutcome(req) {
      reports.push(req);
      return { ok: true, outcome_id: "o", applied: true };
    },
  };
  return { c, decides, reports };
}

function dogfood(action: DecideResponse["action"] = "act") {
  const d = tmp();
  const m = client(action);
  const df = new Dogfood({ client: m.c, user: "u", agent: "a", permissionLog: { dir: d } });
  const fire = (native: string, payload: Record<string, unknown>) => {
    const { event, full } = ev(native, payload);
    df.observe(event, full, native);
  };
  return { d, df, fire, ...m };
}

describe("dogfood: permission log and live answers", () => {
  it("logs a shadow permission outcome with P and threshold, no text", async () => {
    const t = dogfood();
    t.fire("PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls -la" } });
    t.fire("PostToolUse", { tool_name: "Bash", tool_input: { command: "ls -la" }, tool_response: {} });
    await t.df.idle();
    expect(readRecords(t.d)).toEqual([expect.objectContaining({ type: "ask_or_proceed", tool: "Bash", p: 0.97, threshold: 0.9, outcome: "accepted", live: false })]);
    expect(t.decides[0]!.shadow).toBe(true);
  });

  it("logs a coarse redacted description of what was asked, never the full command or secrets", async () => {
    const t = dogfood();
    const cmd = "curl -H 'Authorization: Bearer SECRETTOKEN123456789' https://x.io";
    t.fire("PermissionRequest", { tool_name: "Bash", tool_input: { command: cmd } });
    t.fire("PostToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_response: {} });
    await t.df.idle();
    const [r] = readRecords(t.d);
    expect(r?.what).toMatch(/^Bash/);
    expect(JSON.stringify(r)).not.toContain("SECRETTOKEN");
  });

  it("logs the permission mode, so auto-mode approvals can be told apart from the user's own", async () => {
    const t = dogfood();
    for (const mode of ["default", "auto"]) {
      t.fire("PermissionRequest", { permission_mode: mode, tool_name: "Bash", tool_input: { command: "ls -la" } });
      t.fire("PostToolUse", { tool_name: "Bash", tool_input: { command: "ls -la" }, tool_response: {} });
      await t.df.idle();
    }
    const recs = readRecords(t.d);
    expect(recs.map((r) => r.mode)).toEqual(["default", "auto"]);
    expect(recs.filter(isUserDecision)).toHaveLength(1);
  });

  it("answers live when the API says act, then settles on the next prompt", async () => {
    const t = dogfood("act");
    const { event, full } = ev("PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls -la" } });
    expect(await t.df.answerPermission(event, full)).toBe(true);
    expect(t.decides[0]!.shadow).toBe(false);
    t.fire("PostToolUse", { tool_name: "Bash", tool_input: { command: "ls -la" }, tool_response: {} });
    await t.df.idle();
    expect(readRecords(t.d)).toEqual([]); // held until the next prompt
    t.fire("UserPromptSubmit", { prompt: "great, now add tests" });
    await t.df.idle();
    expect(readRecords(t.d)).toEqual([expect.objectContaining({ outcome: "accepted", live: true, auto: true })]);
    expect(t.reports).toEqual([expect.objectContaining({ decision_id: "dec_1", outcome: "accepted" })]);
  });

  it("a correction in the next prompt marks the auto answer undone", async () => {
    const t = dogfood("act");
    const { event, full } = ev("PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls -la" } });
    await t.df.answerPermission(event, full);
    t.fire("PostToolUse", { tool_name: "Bash", tool_input: { command: "ls -la" }, tool_response: {} });
    t.fire("UserPromptSubmit", { prompt: "no, undo that" });
    await t.df.idle();
    expect(readRecords(t.d)).toEqual([expect.objectContaining({ outcome: "undone", auto: true })]);
    expect(t.reports[0]).toMatchObject({ outcome: "undone", finals: { approve: false } });
  });

  it("an interrupt of an auto-answered tool is undone", async () => {
    const t = dogfood("act");
    const { event, full } = ev("PermissionRequest", { tool_name: "Bash", tool_input: { command: "sleep 100" } });
    await t.df.answerPermission(event, full);
    t.fire("PostToolUseFailure", { tool_name: "Bash", tool_input: { command: "sleep 100" }, is_interrupt: true });
    await t.df.idle();
    expect(readRecords(t.d)).toEqual([expect.objectContaining({ outcome: "undone", auto: true })]);
  });

  it("does not answer when the API says ask, and logs the outcome as live, not auto", async () => {
    const t = dogfood("ask");
    const { event, full } = ev("PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls -la" } });
    expect(await t.df.answerPermission(event, full)).toBe(false);
    t.fire("PostToolUse", { tool_name: "Bash", tool_input: { command: "ls -la" }, tool_response: {} });
    await t.df.idle();
    const [r] = readRecords(t.d);
    expect(r).toMatchObject({ outcome: "accepted", live: true });
    expect(r!.auto).toBeUndefined();
  });

  it("fails closed to the normal prompt when the API is down", async () => {
    const d = tmp();
    const df = new Dogfood({
      client: { decide: async () => Promise.reject(new Error("down")), reportOutcome: async () => ({ ok: true, outcome_id: "o", applied: true }) },
      user: "u", agent: "a", permissionLog: { dir: d },
    });
    const { event, full } = ev("PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls" } });
    expect(await df.answerPermission(event, full)).toBe(false);
  });
});

describe("daemon: auto path", () => {
  const req = (tool: string, input: Record<string, unknown>) => ({
    agent: "claude_code", nativeEvent: "PermissionRequest",
    payload: { session_id: SID, cwd: CWD, hook_event_name: "PermissionRequest", tool_name: tool, tool_input: input },
  });
  const ALLOW = { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } }), exitCode: 0 };

  function setup(mode: "auto" | "shadow" = "auto") {
    const store = openStore(":memory:");
    ensureShadowMode(store);
    store.saveSettings(buildSettings(undefined, [{ kind: "action", action: "add_dependency" }], []));
    if (mode === "auto") setMode(store, "ask_or_proceed", "auto");
    return { store, ...dogfood("act") };
  }

  it("answers allow for an auto type when the API says act", async () => {
    const t = setup();
    expect(await handleEvent(req("Bash", { command: "ls -la" }) as never, t.store, { dogfood: t.df })).toEqual(ALLOW);
    expect(t.decides).toHaveLength(1);
    expect(t.decides[0]!.shadow).toBe(false);
    t.store.close();
  });

  it("asks as usual in shadow mode (and still decides in shadow)", async () => {
    const t = setup("shadow");
    expect(await handleEvent(req("Bash", { command: "ls -la" }) as never, t.store, { dogfood: t.df })).toEqual({ exitCode: 0 });
    await t.df.idle();
    expect(t.decides.map((d) => d.shadow)).toEqual([true]);
    t.store.close();
  });

  it("never answers a red line or a credential read, even for an auto type", async () => {
    const t = setup();
    expect(await handleEvent(req("Bash", { command: "npm install left-pad" }) as never, t.store, { dogfood: t.df })).toEqual({ exitCode: 0 });
    const cred = await handleEvent(req("Read", { file_path: "/Users/someone/.ssh/id_rsa" }) as never, t.store, { dogfood: t.df });
    expect(cred).not.toEqual(ALLOW);
    await t.df.idle();
    expect(t.decides.every((d) => d.shadow)).toBe(true);
    t.store.close();
  });

  it("pauses the type and notifies after an undone auto answer; offers a ready type once", () => {
    const d = tmp();
    const store = openStore(":memory:");
    const notes: string[] = [];
    const notifier: Notifier = { desktop: async (_t, m) => (notes.push(m), { ok: true } as never), slack: async () => ({ ok: true }) as never };
    setAutoOn(store, false); // a ready type waits for you
    setMode(store, "ask_or_proceed", "auto");
    onPermissionRecord(rec({ live: true, auto: true, outcome: "undone" }), d, store, notifier);
    expect(modeOf(store, "ask_or_proceed")).toBe("shadow");
    expect(notes[0]).toMatch(/^Permission prompts paused: .*back to asking you\.$/);

    for (const r of history(60, 25, "file_placement")) appendRecord(d, r);
    const last = rec({ type: "file_placement" });
    appendRecord(d, last);
    onPermissionRecord(last, d, store, notifier);
    onPermissionRecord(last, d, store, notifier);
    expect(notes.filter((n) => /^Permission prompts is ready: right \d+ of \d+\. Turn on: personify on prompts$/.test(n))).toHaveLength(1);
    store.close();
  });
});

describe("formatClaudeCode: allow", () => {
  it("formats an allow answer only for PermissionRequest", () => {
    const a = { action: "answer" as const, answer: "allow", decisionId: "auto" };
    expect(JSON.parse(formatClaudeCode("PermissionRequest", a).stdout!)).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
  });
});

describe("personify auto", () => {
  function env() {
    const home = tmp();
    const e = makeEnv(home, 0, join(home, ".personify"));
    const store = openStore(e.dbPath);
    ensureShadowMode(store);
    store.close();
    return e;
  }

  it("refuses to turn on a type that is not ready, and never destructive", () => {
    const e = env();
    for (const r of history(10, 5)) appendRecord(e.personifyDir, r);
    const r = autoCommand(["on", "ask_or_proceed"], e);
    expect(r.code).toBe(1);
    expect(r.lines[0]).toMatch(/Not ready/);
    expect(autoCommand(["on", "destructive"], e).code).toBe(1);
    expect(autoCommand(["on", "bogus"], e).code).toBe(1);
  });

  it("turns a ready type on and off", () => {
    const e = env();
    for (const r of history(60, 25)) appendRecord(e.personifyDir, r);
    expect(autoStatusLines(e).join("\n")).toMatch(/READY: `personify auto on ask_or_proceed`/);
    expect(autoCommand(["on", "ask_or_proceed"], e)).toMatchObject({ code: 0 });
    let store: Store = openStore(e.dbPath);
    expect(modeOf(store, "ask_or_proceed")).toBe("auto");
    store.close();
    expect(autoCommand(["off", "--all"], e).lines[0]).toMatch(/^Off: routine commands/);
    store = openStore(e.dbPath);
    expect(modeOf(store, "ask_or_proceed")).toBe("shadow");
    store.close();
  });
});

