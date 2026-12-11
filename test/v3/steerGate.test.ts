import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleEvent } from "../../src/daemon/server.js";
import { openStore, type Store } from "../../src/daemon/store.js";
import { configureEngine, flushShadow, handle } from "../../src/engine/index.js";
import { callsOf } from "../../src/v3/log.js";
import { setSuggest } from "../../src/v3/autonomy.js";
import { kindStatus, modeKey } from "../../src/v3/trust.js";
import { earnKind } from "./earn.js";

let dir: string;
let cwd: string;
let store: Store;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pfy-steer-")));
  cwd = join(dir, "app");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  store = openStore(":memory:");
  store.saveSettings({ userId: "local", confidenceThreshold: 0.9, preferAskOverGuess: true, redLines: [{ kind: "action", action: "delete_files" }], escalation: { desktop: false }, shareAnonymousDecisions: false, includedRepos: [cwd] });
  // A past where renames always came back: the model is as sure as it gets.
  for (let i = 0; i < 80; i++) store.upsertV3({ id: `n${i}`, kind: "naming", repo: "app", ts: new Date(Date.UTC(2026, 0, 1, i)).toISOString(), context: "ran: mv src/a.ts src/b.ts", features: {}, options: ["proceed", "check"], choice: "check", source: "history", weight: 1 });
  configureEngine({ store, name: "Sam", deadlineMs: 200 });
});
afterEach(async () => {
  await flushShadow();
  rmSync(dir, { recursive: true, force: true });
});

const send = async (nativeEvent: string, payload: Record<string, unknown>, session = "s1"): Promise<string> =>
  (await handleEvent({ agent: "claude_code", nativeEvent, payload: { session_id: session, cwd, hook_event_name: nativeEvent, ...payload } }, store, { engine: handle, optOutDir: dir })).stdout ?? "";
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });

describe("steers earn trust first", () => {
  it("never steers a kind at 0 of 30, even when turned on and sure; logs what it would have said", async () => {
    store.setBehaviourMode(modeKey("naming"), "", "auto");
    expect(kindStatus(store, "naming").labelled).toBe(0);
    for (let i = 0; i < 12; i++) expect(await send("PreToolUse", bash(`mv src/a${i}.ts src/b${i}.ts`))).not.toContain("Sam usually");
    const calls = callsOf(store, "s1").filter((c) => c.kind === "naming");
    expect(calls).toHaveLength(12);
    expect(calls.every((c) => c.shadow === true && c.reason?.startsWith("would have steered:"))).toBe(true);
    expect(calls[0]!.confidence).toBeGreaterThanOrEqual(0.9);
  });

  it("stays watch-only when it passed the bar but was not turned on", async () => {
    earnKind(store, "naming", "app");
    store.setBehaviourMode(modeKey("naming"), "", "shadow");
    expect(await send("PreToolUse", bash("mv src/a.ts src/b.ts"))).toBe("");
  });

  it("steers once turned on and past the bar", async () => {
    earnKind(store, "naming", "app");
    expect(await send("PreToolUse", bash("mv src/a.ts src/b.ts"))).toContain("Sam usually");
  });

  it("still holds red lines and still says what the prompt ruled out", async () => {
    expect(await send("PreToolUse", bash("rm -rf src"))).toContain('"ask"');
    await send("UserPromptSubmit", { prompt: "Fix the bug but do not commit anything" }, "s2");
    expect(await send("PreToolUse", bash("git commit -am wip"), "s2")).toContain("said not to commit");
  });
});

describe("suggests only", () => {
  it("steers in one line without having earned it, and doesn't score that call", async () => {
    setSuggest(store, "v3:naming", true);
    const said = JSON.parse(await send("PreToolUse", bash("mv src/a.ts src/b.ts"))) as { hookSpecificOutput: { permissionDecision?: string; additionalContext: string } };
    expect(said.hookSpecificOutput.permissionDecision).toBeUndefined();
    expect(said.hookSpecificOutput.additionalContext).toContain("Sam usually");
    expect(said.hookSpecificOutput.additionalContext).not.toContain("\n");
    const call = callsOf(store, "s1").find((c) => c.kind === "naming")!;
    expect(call.shadow).toBeUndefined();
    expect(call.features.suggested).toBe(1);
  });

  it("never blocks or asks", async () => {
    setSuggest(store, "v3:naming", true);
    const said = await send("PreToolUse", bash("mv src/a.ts src/b.ts"));
    expect(said).not.toContain('"ask"');
    expect(said).not.toContain('"deny"');
  });
});
