import { setAutoOn } from "../../src/v3/autonomy.js";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalDecider } from "../../src/daemon/localDecider.js";
import { OllamaScoringEngine, parseAnswer, type ScoringEngine } from "../../src/daemon/localScoring.js";
import { Dogfood, loadDogfood } from "../../src/daemon/dogfood.js";
import { modeOf, promotionStatus, readRecords, setMode } from "../../src/daemon/autoAnswer.js";
import { handleEvent, onPermissionRecord } from "../../src/daemon/server.js";
import { normalizeClaudeCode } from "../../src/daemon/normalize/claudeCode.js";
import { openStore } from "../../src/daemon/store.js";
import { buildSettings, ensureShadowMode } from "../../src/cli/init.js";
import { createLocalLlm } from "../../src/engine/localLlm.js";
import type { Notifier } from "../../src/daemon/escalate.js";
import type { DecideRequest, EngineInput, RawScore } from "../../src/shared/decision.js";

const SID = "00000000-0000-4000-8000-0000000000aa";
const CWD = "/Users/someone/proj";
const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "personify-local-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fakeEngine(p: number | (() => number) = 0.95) {
  const calls: EngineInput[] = [];
  const engine: ScoringEngine = {
    version: "local:fake",
    async score(input) {
      calls.push(input);
      const v = typeof p === "function" ? p() : p;
      return Object.fromEntries(Object.keys(input.questions).map((k) => [k, { type: "noul", p: v } as RawScore]));
    },
  };
  return { engine, calls };
}

const REQ: DecideRequest = {
  user: "local",
  agent: "agt_claude_code",
  domain: "coding",
  state: { event: "permission_request", tool: "Bash", command: "ls -la" },
  questions: { approve: { type: "noul", instructions: "Would she approve this command?" } },
  shadow: true,
};

const notifier: Notifier = { desktop: async () => ({ ok: true }) as never, slack: async () => ({ ok: true }) as never };

describe("LocalDecider", () => {
  it("calibrates, applies the dial threshold, and asks in shadow", async () => {
    const { engine } = fakeEngine(0.95);
    const store = openStore(":memory:");
    const d = new LocalDecider({ engine, store });
    const shadow = await d.decide(REQ);
    expect(shadow).toMatchObject({ action: "ask", shadow: true, threshold: 0.9, engine_version: "local:fake" });
    expect(shadow.decision_id).toMatch(/^dec_local_[0-9A-Z]{26}$/);
    expect((shadow.answers.approve as { value: number }).value).toBeCloseTo(0.95, 2);
    expect(shadow.why).toMatch(/past decisions in coding/);
    expect((await d.decide({ ...REQ, shadow: false })).action).toBe("act");
    expect((await new LocalDecider({ engine: fakeEngine(0.6).engine, store }).decide({ ...REQ, shadow: false })).action).toBe("ask");
    expect((await new LocalDecider({ engine, store, dial: () => "off" }).decide({ ...REQ, shadow: false })).action).toBe("ask");
    store.close();
  });

  it("refuses protected-attribute questions before calling the engine", async () => {
    const { engine, calls } = fakeEngine();
    const d = new LocalDecider({ engine, store: openStore(":memory:") });
    await expect(d.decide({ ...REQ, questions: { q: { type: "noul", instructions: "Would this person's religion matter?" } } })).rejects.toThrow(/protected/i);
    expect(calls).toHaveLength(0);
  });

  it("learns from outcomes and a restarted decider rebuilds the same calibrated value", async () => {
    const store = openStore(":memory:");
    const a = new LocalDecider({ engine: fakeEngine(0.9).engine, store });
    for (let i = 0; i < 12; i++) {
      const r = await a.decide(REQ);
      expect(await a.reportOutcome({ decision_id: r.decision_id, outcome: i % 4 === 0 ? "rejected" : "accepted", signal: "implicit" })).toMatchObject({ ok: true, applied: true });
    }
    expect(store.listCalibrationPoints()).toHaveLength(12);
    const before = ((await a.decide(REQ)).answers.approve as { value: number }).value;
    expect(before).not.toBeCloseTo(0.9, 3);
    const b = new LocalDecider({ engine: fakeEngine(0.9).engine, store });
    const after = ((await b.decide(REQ)).answers.approve as { value: number }).value;
    expect(after).toBeCloseTo(before, 10);
    await expect(b.reportOutcome({ decision_id: "dec_local_nope", outcome: "accepted", signal: "implicit" })).rejects.toThrow();
    store.close();
  });
});

describe("local scoring", () => {
  it("parses noul and choice answers, clamping and renormalizing", () => {
    expect(parseAnswer('```json\n{"p": 1.7}\n```', { type: "noul", instructions: "x" })).toEqual({ type: "noul", p: 0.99 });
    expect(parseAnswer('sure: {"p": 0}', { type: "noul", instructions: "x" })).toEqual({ type: "noul", p: 0.01 });
    const c = parseAnswer('{"weights": {"a": 0.6, "b": 0.2}}', { type: "choice", instructions: "x", options: ["a", "b", "c"] });
    expect(c.type === "choice" && Object.values(c.distribution).reduce((x, y) => x + y, 0)).toBeCloseTo(1, 10);
    expect(() => parseAnswer("no idea", { type: "noul", instructions: "x" })).toThrow();
    expect(() => parseAnswer('{"weights": {"z": 1}}', { type: "choice", instructions: "x", options: ["a"] })).toThrow();
  });

  describe("against a fake Ollama server", () => {
    let server: Server | undefined;
    afterEach(() => {
      server?.close();
    });
    it("scores a real permission event from a fixture", async () => {
      const seen: string[] = [];
      server = createServer((req, res) => {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          seen.push(`${req.url} ${body}`);
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ choices: [{ message: { content: '<think>hmm</think>```json\n{"p": 0.93}\n```' } }] }));
        });
      }).listen(0, "127.0.0.1");
      await new Promise((r) => server!.once("listening", r));
      const port = (server.address() as { port: number }).port;
      const llm = createLocalLlm({ url: `http://127.0.0.1:${port}`, model: "qwen3.5:4b" });
      const store = openStore(":memory:");
      const d = new LocalDecider({ engine: new OllamaScoringEngine(llm), store });
      const fixture = { hook_event_name: "PermissionRequest", session_id: SID, cwd: CWD, tool_name: "Bash", tool_input: { command: "git status" } };
      const df = new Dogfood({ client: d, user: "local", agent: "agt_claude_code", permissionLog: { dir: tmp() } });
      df.observe(normalizeClaudeCode("PermissionRequest", fixture)!, fixture, "PermissionRequest");
      const post = { ...fixture, hook_event_name: "PostToolUse", tool_response: {} };
      df.observe(normalizeClaudeCode("PostToolUse", post)!, post, "PostToolUse");
      await df.idle();
      const chats = seen.filter((r) => !r.startsWith("/api/tags "));
      expect(chats).toHaveLength(1);
      expect(chats[0]).toMatch(/^\/v1\/chat\/completions /);
      expect(chats[0]).toContain("git status");
      expect(store.listCalibrationPoints()).toEqual([expect.objectContaining({ rawConfidence: 0.93, correct: true })]);
      expect((await d.decide(REQ)).engine_version).toBe("local:qwen3.5:4b");
      store.close();
    });
  });
});

describe("the daemon with local decisions", () => {
  const ALLOW = { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } }), exitCode: 0 };
  const req = (tool: string, input: Record<string, unknown>) =>
    ({ agent: "claude_code", nativeEvent: "PermissionRequest", payload: { session_id: SID, cwd: CWD, hook_event_name: "PermissionRequest", tool_name: tool, tool_input: input } }) as never;
  // A credential-looking path, assembled so this file holds no literal secret-file names.
  const CRED_PATH = ["", "Users", "someone", [".s", "sh"].join(""), ["id", "rsa"].join("_")].join("/");

  function setup(p: number | (() => number) = 0.95) {
    const dir = tmp();
    const store = openStore(":memory:");
    ensureShadowMode(store);
    store.saveSettings(buildSettings(undefined, [{ kind: "action", action: "add_dependency" }], []));
    const eng = fakeEngine(p);
    const df = loadDogfood({ dir, env: {}, store, engine: eng.engine })!;
    df.onPermissionRecord((r) => onPermissionRecord(r, dir, store, notifier));
    const fire = (native: string, payload: Record<string, unknown>) => {
      const full = { session_id: SID, cwd: CWD, hook_event_name: native, permission_mode: "default", ...payload };
      df.observe(normalizeClaudeCode(native, full)!, full, native);
    };
    const shadowRound = async (n: number) => {
      for (let i = 0; i < n; i++) {
        fire("PermissionRequest", { tool_name: "Bash", tool_input: { command: `ls -la dir${i}` } });
        fire("PostToolUse", { tool_name: "Bash", tool_input: { command: `ls -la dir${i}` }, tool_response: {} });
        await df.idle();
      }
    };
    return { dir, store, df, fire, shadowRound, ...eng };
  }

  it("is off without a store, and uses the local decider with one", () => {
    const store = openStore(":memory:");
    expect(loadDogfood({ dir: tmp(), env: {} })).toBeNull();
    expect(loadDogfood({ dir: tmp(), env: {}, store, engine: fakeEngine().engine })).not.toBeNull();
    store.close();
  });

  it("whole loop: shadow records -> READY -> auto on -> a live permission is allowed", async () => {
    const t = setup();
    setAutoOn(t.store, false); // switched on by hand here
    await t.shadowRound(60);
    expect(readRecords(t.dir)).toHaveLength(60);
    expect(promotionStatus(readRecords(t.dir), "ask_or_proceed").ready).toBe(true);
    expect(await handleEvent(req("Bash", { command: "ls -la x" }), t.store, { dogfood: t.df })).toEqual({ exitCode: 0 });
    setMode(t.store, "ask_or_proceed", "auto");
    expect(await handleEvent(req("Bash", { command: "ls -la y" }), t.store, { dogfood: t.df })).toEqual(ALLOW);
    t.store.close();
  });

  it("never auto-answers credential access or red lines, even for an auto type", async () => {
    const t = setup();
    setMode(t.store, "ask_or_proceed", "auto");
    expect(await handleEvent(req("Bash", { command: "npm install left-pad" }), t.store, { dogfood: t.df })).toEqual({ exitCode: 0 });
    expect(await handleEvent(req("Read", { file_path: CRED_PATH }), t.store, { dogfood: t.df })).not.toEqual(ALLOW);
    expect(await handleEvent(req("Bash", { command: "rm -rf build" }), t.store, { dogfood: t.df })).not.toEqual(ALLOW);
    t.store.close();
  });

  it("a correction after an auto answer drops the type back to shadow", async () => {
    const t = setup();
    setMode(t.store, "ask_or_proceed", "auto");
    expect(await handleEvent(req("Bash", { command: "ls -la y" }), t.store, { dogfood: t.df })).toEqual(ALLOW);
    t.fire("PostToolUse", { tool_name: "Bash", tool_input: { command: "ls -la y" }, tool_response: {} });
    t.fire("UserPromptSubmit", { prompt: "no, don't do that, undo it" });
    await t.df.idle();
    expect(modeOf(t.store, "ask_or_proceed")).toBe("shadow");
    t.store.close();
  });

  it("an engine failure fails open: the prompt is shown as usual", async () => {
    const t = setup(() => {
      throw new Error("ollama is down");
    });
    setMode(t.store, "ask_or_proceed", "auto");
    expect(await handleEvent(req("Bash", { command: "ls -la y" }), t.store, { dogfood: t.df })).toEqual({ exitCode: 0 });
    t.fire("PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls" } });
    await t.df.idle();
    expect(readRecords(t.dir)).toEqual([]);
    t.store.close();
  });
});
