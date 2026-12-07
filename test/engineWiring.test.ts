import { afterEach, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { handleEvent, startServer } from "../src/daemon/server.js";
import {
  DEFAULT_TIMEOUTS,
  loadEngine,
  runEngine,
  stubHandle,
  timeoutFor,
  type EngineHandle,
} from "../src/daemon/engine.js";
import { openStore } from "../src/daemon/store.js";
import type { AgentEvent, HookAction } from "../src/shared/schema.js";

const SID = "sess-engine-1";
const payload = (extra: Record<string, unknown> = {}) => ({
  session_id: SID,
  cwd: "/Users/someone/projects/demo",
  transcript_path: "/Users/someone/.claude/projects/demo/s.jsonl",
  ...extra,
});
const PRE = payload({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
const POST = payload({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
const STOP = payload({ hook_event_name: "Stop", stop_hook_active: false });
const req = (nativeEvent: string, p: unknown) => ({ agent: "claude_code" as const, nativeEvent, payload: p });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fast = { decisionMs: 200, observeMs: 30 };

describe("engine wiring", () => {
  it("passes the normalized event and the raw payload to engine.handle", async () => {
    const seen: Array<{ event: AgentEvent; raw: unknown }> = [];
    const engine: EngineHandle = async (event, raw) => {
      seen.push({ event, raw });
      return { action: "allow" };
    };
    await handleEvent(req("PreToolUse", PRE), undefined, { engine });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.event.kind).toBe("pre_tool");
    expect(seen[0]!.event.sessionId).toBe(SID);
    expect(seen[0]!.raw).toEqual(PRE);
  });

  it("formats an engine deny for PreToolUse", async () => {
    const engine: EngineHandle = async () => ({ action: "deny", reason: "stay on the goal" });
    const res = await handleEvent(req("PreToolUse", PRE), undefined, { engine });
    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout!).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("formats an engine answer for Stop as a block", async () => {
    const engine: EngineHandle = async () => ({ action: "answer", answer: "yes, use sqlite", decisionId: "d1" });
    const res = await handleEvent(req("Stop", STOP), undefined, { engine });
    expect(JSON.parse(res.stdout!)).toEqual({ decision: "block", reason: "yes, use sqlite" });
  });

  it("does not call the engine for events that fail normalization", async () => {
    let calls = 0;
    const engine: EngineHandle = async () => {
      calls++;
      return { action: "allow" };
    };
    expect(await handleEvent(req("SomethingNew", PRE), undefined, { engine })).toEqual({ exitCode: 0 });
    expect(calls).toBe(0);
  });

  it("defaults to the allow stub when no engine is given", async () => {
    expect(await stubHandle({} as AgentEvent, {})).toEqual({ action: "allow" });
    expect(await handleEvent(req("PreToolUse", PRE))).toEqual({ exitCode: 0 });
  });

  it("loadEngine falls back to the stub while src/engine exports no handle", async () => {
    const h = await loadEngine();
    expect(typeof h).toBe("function");
    expect(await h({} as AgentEvent, {})).toEqual({ action: "allow" });
  });
});

describe("fail open", () => {
  it("default deadlines: decision events 4s, observe events 300ms", () => {
    expect(DEFAULT_TIMEOUTS).toEqual({ decisionMs: 4000, observeMs: 300 });
    for (const e of ["PreToolUse", "PermissionRequest", "Stop", "UserPromptSubmit", "SessionStart", "PreCompact", "beforeShellExecution"]) {
      expect(timeoutFor(e)).toBe(4000);
    }
    for (const e of ["PostToolUse", "SessionEnd", "Notification", "postToolUse"]) {
      expect(timeoutFor(e)).toBe(300);
    }
  });

  it("a throwing engine yields exit 0 with no output", async () => {
    const engine: EngineHandle = async () => {
      throw new Error("engine exploded");
    };
    expect(await handleEvent(req("PreToolUse", PRE), undefined, { engine })).toEqual({ exitCode: 0 });
  });

  it("a synchronously throwing engine yields exit 0", async () => {
    const engine = (() => {
      throw new Error("sync boom");
    }) as unknown as EngineHandle;
    expect(await handleEvent(req("Stop", STOP), undefined, { engine })).toEqual({ exitCode: 0 });
  });

  it("a malformed engine result is treated as allow", async () => {
    for (const bad of [undefined, null, "deny", { action: "explode" }, 5]) {
      const engine = (async () => bad) as unknown as EngineHandle;
      expect(await handleEvent(req("PreToolUse", PRE), undefined, { engine })).toEqual({ exitCode: 0 });
    }
  });

  it("an observe event times out to allow at the observe deadline", async () => {
    const engine: EngineHandle = async () => {
      await sleep(150);
      return { action: "deny", reason: "too late" };
    };
    const t0 = Date.now();
    const res = await handleEvent(req("PostToolUse", POST), undefined, { engine, timeouts: fast });
    expect(res).toEqual({ exitCode: 0 });
    expect(Date.now() - t0).toBeLessThan(120);
  });

  it("a decision event waits past the observe deadline but not past its own", async () => {
    const slowOk: EngineHandle = async () => {
      await sleep(100); // > observeMs (30), < decisionMs (200)
      return { action: "deny", reason: "arrived in time" };
    };
    const ok = await handleEvent(req("PreToolUse", PRE), undefined, { engine: slowOk, timeouts: fast });
    expect(JSON.parse(ok.stdout!).hookSpecificOutput.permissionDecisionReason).toBe("arrived in time");

    const tooSlow: EngineHandle = async () => {
      await sleep(600);
      return { action: "deny", reason: "too late" };
    };
    const t0 = Date.now();
    const late = await handleEvent(req("PreToolUse", PRE), undefined, { engine: tooSlow, timeouts: fast });
    expect(late).toEqual({ exitCode: 0 });
    expect(Date.now() - t0).toBeLessThan(450);
  });

  it("an engine still loading counts against the deadline", async () => {
    const loading = new Promise<EngineHandle>(() => undefined); // never resolves
    const res = await handleEvent(req("PreToolUse", PRE), undefined, { engine: loading, timeouts: { decisionMs: 50, observeMs: 20 } });
    expect(res).toEqual({ exitCode: 0 });
  });

  it("a late rejection after the deadline is not an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    const engine: EngineHandle = async () => {
      await sleep(80);
      throw new Error("late failure");
    };
    const event = { id: "x", agent: "claude_code", kind: "post_tool", sessionId: SID, timestamp: "", cwd: "" } as AgentEvent;
    expect(await runEngine(engine, event, {}, "PostToolUse", fast)).toEqual({ action: "allow" });
    await sleep(150);
    process.off("unhandledRejection", onUnhandled);
    expect(unhandled).toEqual([]);
  });

  it("reports the failure reason (no payload) to the log hook", async () => {
    const logs: string[] = [];
    const engine: EngineHandle = async () => {
      await sleep(100);
      return { action: "allow" };
    };
    await handleEvent(req("PostToolUse", POST), undefined, { engine, timeouts: fast, log: (m) => logs.push(m) });
    expect(logs).toEqual(["engine timeout event=PostToolUse kind=post_tool"]);
  });
});

describe("over HTTP", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((r) => {
        s.closeAllConnections();
        s.close(() => r());
      });
    }
  });

  it("POST /event runs normalize -> engine -> format and returns the native output", async () => {
    const store = openStore(":memory:");
    const engine: EngineHandle = async (e): Promise<HookAction> =>
      e.kind === "stop" ? { action: "answer", answer: "ship it", decisionId: "d9" } : { action: "allow" };
    const server = startServer({ port: 0, store, engine });
    servers.push(server);
    await new Promise<void>((r) => server.once("listening", () => r()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (nativeEvent: string, p: unknown) =>
      fetch(`${base}/event`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req(nativeEvent, p)) }).then((r) => r.json());
    expect(await post("Stop", STOP)).toEqual({ stdout: JSON.stringify({ decision: "block", reason: "ship it" }), exitCode: 0 });
    expect(await post("PreToolUse", PRE)).toEqual({ exitCode: 0 });
    expect(store.listEventsBySession(SID).map((e) => e.kind)).toEqual(["stop", "pre_tool"]);
  });
});

describe("done-check: engine deny on stop events", () => {
  const doneCheck: EngineHandle = async () => ({ action: "deny", reason: "Not done: tests still failing." });

  it("Claude Code Stop + deny -> block", async () => {
    const res = await handleEvent(req("Stop", STOP), undefined, { engine: doneCheck });
    expect(res).toEqual({ stdout: JSON.stringify({ decision: "block", reason: "Not done: tests still failing." }), exitCode: 0 });
  });

  it("Claude Code Stop + deny with stop_hook_active:true -> allow, even though the engine denies", async () => {
    const res = await handleEvent(req("Stop", { ...STOP, stop_hook_active: true }), undefined, { engine: doneCheck });
    expect(res).toEqual({ exitCode: 0 });
  });

  it("Cursor stop + deny -> followup_message", async () => {
    const res = await handleEvent(
      { agent: "cursor", nativeEvent: "stop", payload: { conversation_id: "c1", workspace_roots: ["/Users/someone/demo"], hook_event_name: "stop", status: "completed" } },
      undefined,
      { engine: doneCheck },
    );
    expect(res).toEqual({ stdout: JSON.stringify({ followup_message: "Not done: tests still failing." }), exitCode: 0 });
  });

  it("Codex stays watch-only: deny produces no output", async () => {
    const res = await handleEvent({ agent: "codex", nativeEvent: "Stop", payload: STOP }, undefined, { engine: doneCheck });
    expect(res).toEqual({ exitCode: 0 });
  });
});
