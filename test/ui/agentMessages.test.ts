/** What an agent is told when something is held, steered or asked, and how "do it anyway" works. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleEvent } from "../../src/daemon/server.js";
import { openStore, type Store } from "../../src/daemon/store.js";
import { configureEngine, flushShadow, handle } from "../../src/engine/index.js";
import { awayReason } from "../../src/daemon/away.js";
import { doneReason } from "../../src/engine/behaviour/done.js";
import { objectionReason } from "../../src/engine/behaviour/objection.js";
import { answerReason } from "../../src/engine/behaviour/question.js";
import { saysOverride } from "../../src/v3/override.js";
import { callsOf } from "../../src/v3/log.js";
import { earnKind } from "../v3/earn.js";

let dir: string;
let cwd: string;
let store: Store;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pfy-say-")));
  cwd = join(dir, "app");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  store = openStore(":memory:");
  store.saveSettings({ userId: "local", confidenceThreshold: 0.9, preferAskOverGuess: true, redLines: [{ kind: "action", action: "force_push" }], escalation: { desktop: false }, shareAnonymousDecisions: false, includedRepos: [cwd] });
  configureEngine({ store, name: "the user", deadlineMs: 200 });
});
afterEach(async () => {
  await flushShadow();
  rmSync(dir, { recursive: true, force: true });
});

async function send(nativeEvent: string, payload: Record<string, unknown>): Promise<Record<string, any>> {
  const out = await handleEvent({ agent: "claude_code", nativeEvent, payload: { session_id: "s1", cwd, hook_event_name: nativeEvent, ...payload } }, store, { engine: handle, optOutDir: dir });
  // The prompt hook answers in plain text, the others in JSON.
  if (!out.stdout) return {};
  return out.stdout.startsWith("{") ? (JSON.parse(out.stdout) as Record<string, any>) : { reason: out.stdout };
}
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });
const said = (r: Record<string, any>): string => r.hookSpecificOutput?.permissionDecisionReason ?? r.hookSpecificOutput?.additionalContext ?? r.reason ?? "";
const push = "git push --force origin main";

describe("messages to the agent", () => {
  it("held: one line, what and why", async () => {
    expect(said(await send("PreToolUse", bash(push)))).toBe(`Personify: held "${push}": it's one of the user's red lines. Ask them before running it.`);
  });

  it("steered: how sure, from how many, what the user usually does", async () => {
    earnKind(store, "naming", "app");
    const text = said(await send("PreToolUse", bash("mv src/a.ts src/b.ts")));
    expect(text).toMatch(/^Personify \(\d+% sure, from \d+ past calls\): the user usually keeps the existing names\. Do that unless the task says otherwise\.$/);
  });

  it("every other message starts with Personify", () => {
    const rule = { id: "r", text: "Run it end to end", decisionType: "done_ness", scope: { kind: "global" }, timesSeen: 3, strength: "strong", lastSeen: new Date(0).toISOString(), sourceDecisionIds: [], confirmedByUser: true, active: true } as const;
    for (const text of [awayReason("the user"), doneReason("Sam", [rule as never]), objectionReason("Sam", [rule as never]), answerReason("Sam", [{ question: "q?", choice: "yes" }])]) {
      expect(text).toMatch(/^Personify: /);
      expect(text.split("\n").length).toBeLessThanOrEqual(2);
    }
  });
});

describe("do it anyway", () => {
  it("knows the phrases, and not ordinary talk", () => {
    for (const yes of ["ignore personify", "just do it anyway", "Go ahead anyway.", "override Personify and push"]) expect(saysOverride(yes)).toBe(true);
    for (const no of ["do it", "ignore the tests", "anyway, next task", undefined]) expect(saysOverride(no)).toBe(false);
  });

  it("lets the held action through once, and records the stop as wrong", async () => {
    await send("PreToolUse", bash(push));
    const reply = await send("UserPromptSubmit", { prompt: "do it anyway" });
    expect(said(reply)).toContain("Personify: noted.");
    expect(await send("PreToolUse", bash(push))).toEqual({});
    const calls = callsOf(store, "s1");
    expect(calls.find((c) => c.outcome === "hold")?.verdict).toBe("wrong");
    expect(calls.at(-1)?.reason).toBe("you said to do it anyway");
    // Only once.
    expect(said(await send("PreToolUse", bash(push)))).toContain("Personify: held");
  });

  it("a steer you override teaches it", async () => {
    earnKind(store, "naming", "app");
    await send("PreToolUse", bash("mv src/a.ts src/b.ts"));
    await send("UserPromptSubmit", { prompt: "ignore personify, rename it" });
    const steer = callsOf(store, "s1").find((c) => c.outcome === "steer")!;
    expect(steer).toMatchObject({ verdict: "wrong", choice: "proceed", source: "review" });
  });

  it("means the held action, even when a done check stopped it afterwards", async () => {
    await send("PreToolUse", bash(push));
    const held = callsOf(store, "s1").find((c) => c.outcome === "hold")!;
    store.upsertV3({ ...held, id: "later:sentback", ts: new Date(Date.parse(held.ts) + 1000).toISOString(), event: "stop", outcome: "steer", context: "stopped the agent from finishing", reason: "sent back before finishing" });
    await send("UserPromptSubmit", { prompt: "do it anyway" });
    expect(await send("PreToolUse", bash(push))).toEqual({});
  });

  it("does nothing when nothing was stopped", async () => {
    await send("PreToolUse", bash("ls"));
    expect(said(await send("UserPromptSubmit", { prompt: "do it anyway" }))).not.toContain("noted");
  });
});
