import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleEvent } from "../../src/daemon/server.js";
import { openStore, type Store } from "../../src/daemon/store.js";
import { configureEngine, flushShadow, handle } from "../../src/engine/index.js";
import { callsOf } from "../../src/v3/log.js";
import { earnKind } from "./earn.js";
import type { AgentName } from "../../src/shared/schema.js";

let dir: string;
let cwd: string;
let store: Store;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pfy-v3a-")));
  cwd = join(dir, "app");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  store = openStore(":memory:");
  store.saveSettings({ userId: "local", confidenceThreshold: 0.9, preferAskOverGuess: true, redLines: [{ kind: "action", action: "delete_files" }, { kind: "path", glob: "db/schema.sql" }], escalation: { desktop: false }, shareAnonymousDecisions: false, includedRepos: [cwd] });
  for (let i = 0; i < 40; i++) store.upsertV3({ id: `n${i}`, kind: "naming", repo: "app", ts: new Date(Date.UTC(2026, 0, 1, i)).toISOString(), context: "ran: mv src/a.ts src/b.ts", features: {}, options: ["proceed", "check"], choice: "check", source: "history", weight: 1 });
  earnKind(store, "naming", "app");
  configureEngine({ store, name: "Sam", deadlineMs: 200 });
});
afterEach(async () => {
  await flushShadow();
  rmSync(dir, { recursive: true, force: true });
});

const send = async (agent: AgentName, nativeEvent: string, payload: Record<string, unknown>): Promise<string> =>
  (await handleEvent({ agent, nativeEvent, payload: { session_id: "x1", conversation_id: "x1", cwd, workspace_roots: [cwd], hook_event_name: nativeEvent, ...payload } }, store, { engine: handle, optOutDir: dir })).stdout ?? "";

describe("Cursor", () => {
  it("gets session context, holds a red line, and receives a steer after the tool ran", async () => {
    expect(await send("cursor", "sessionStart", {})).toContain("judge");
    const mv = { tool_name: "Shell", tool_input: { command: "mv src/a.ts src/b.ts" } };
    expect(await send("cursor", "preToolUse", mv)).toBe("");
    expect(JSON.parse(await send("cursor", "postToolUse", mv)).additional_context).toContain("pushed back");
    expect(JSON.parse(await send("cursor", "preToolUse", { tool_name: "Shell", tool_input: { command: "rm src/a.ts" } })).permission).toBe("deny");
  });
});

describe("Codex", () => {
  it("gets session context, a steer, and a red-line deny", async () => {
    expect(await send("codex", "SessionStart", { source: "startup" })).toContain("judge");
    const steer = JSON.parse(await send("codex", "PreToolUse", { tool_name: "Bash", tool_input: { command: "mv src/a.ts src/b.ts" } }));
    expect(steer.hookSpecificOutput.additionalContext).toContain("pushed back");
    const held = JSON.parse(await send("codex", "PreToolUse", { tool_name: "Bash", tool_input: { command: "rm -rf src" } }));
    expect(held.hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("reads only the file headers of a patch", async () => {
    const patch = (op: string, path: string) => ({ tool_name: "apply_patch", tool_input: { command: `*** Begin Patch\n*** ${op} File: ${path}\n@@\n-const hiddenFormula = rm(x)\n+const hiddenFormula = 3\n*** End Patch` } });
    expect(await send("codex", "PreToolUse", patch("Update", "src/app.ts"))).toBe("");
    expect(await send("codex", "PreToolUse", patch("Delete", "src/old.ts"))).toContain("deny");
    expect(await send("codex", "PreToolUse", patch("Update", "db/schema.sql"))).toContain("deny");
    const logged = JSON.stringify(callsOf(store, "x1"));
    expect(logged).toContain("edited: src/app.ts");
    expect(logged).not.toContain("hiddenFormula");
  });
});
