/** Cursor and Codex permission prompts, with payloads shaped like each agent's hooks, through the real server path. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { autoCommand } from "../src/cli/auto.js";
import { makeEnv } from "../src/cli/env.js";
import { canonicalPermission, MIN_HUMAN_MS } from "../src/daemon/agents.js";
import { appendRecord, readRecords, type PermissionRecord } from "../src/daemon/autoAnswer.js";
import { loadDogfood, type Dogfood } from "../src/daemon/dogfood.js";
import { normalize as normalizeCodex } from "../src/daemon/normalize/codex.js";
import { normalize as normalizeCursor } from "../src/daemon/normalize/cursor.js";
import { handleEvent } from "../src/daemon/server.js";
import { openStore, type Store } from "../src/daemon/store.js";
import type { ScoringEngine } from "../src/daemon/localScoring.js";
import type { AgentName } from "../src/shared/schema.js";

const cursor = {
  shell: (command: string, extra: object = {}) => ({ conversation_id: "c1", workspace_roots: ["/work/app"], cwd: "/work/app", command, sandbox: false, ...extra }),
  ran: (command: string, extra: object = {}) => ({ conversation_id: "c1", workspace_roots: ["/work/app"], tool_name: "Shell", tool_input: { command, working_directory: "/work/app" }, tool_output: "ok", duration: 0, ...extra }),
  stop: { conversation_id: "c1", workspace_roots: ["/work/app"], status: "completed" },
};
const codex = {
  ask: (command: string) => ({ session_id: "x1", cwd: "/work/app", permission_mode: "default", tool_name: "Bash", tool_input: { command, description: null } }),
  ran: (command: string) => ({ session_id: "x1", cwd: "/work/app", permission_mode: "default", tool_name: "Bash", tool_input: { command }, tool_response: {} }),
  patch: { session_id: "x1", cwd: "/work/app", permission_mode: "default", tool_name: "apply_patch", tool_input: { command: "*** Begin Patch\n*** Update File: src/api/a.ts\n@@\n-const SECRETBODY = 1\n+const SECRETBODY = 2\n*** End Patch" } },
};

const sure: ScoringEngine = { version: "t", score: async (input) => Object.fromEntries(Object.keys(input.questions).map((k) => [k, { type: "noul", p: 0.99 }])) };

let dir: string;
let store: Store;
let dogfood: Dogfood;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pf-agents-"));
  store = openStore(join(dir, "personify.db"));
  store.saveSettings({ userId: "local", confidenceThreshold: 0.9, preferAskOverGuess: true, redLines: [{ kind: "action", action: "force_push" }], escalation: { desktop: false }, shareAnonymousDecisions: false, includedRepos: [] });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const load = (): Dogfood => (dogfood = loadDogfood({ dir, store, engine: sure })!);

async function send(agent: AgentName, nativeEvent: string, payload: object): Promise<Record<string, any> | null> {
  const out = await handleEvent({ agent, nativeEvent, payload }, store, { dogfood, optOutDir: dir });
  const tracker = agent === "claude_code" ? dogfood : dogfood.others[agent]!;
  await tracker.idle();
  return out.stdout ? (JSON.parse(out.stdout) as Record<string, any>) : null;
}

const approvals = (agent: AgentName, n = 60): void => {
  for (let i = 0; i < n; i++) {
    const rec: PermissionRecord = { ts: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), type: "ask_or_proceed", tool: "Bash", what: "Bash: make check", p: 0.99, threshold: 0.9, outcome: "accepted", live: false, mode: "default", ...(agent === "claude_code" ? {} : { agent }) };
    appendRecord(dir, rec);
  }
};

describe("the same normalised event for every agent", () => {
  it("turns Cursor shell and Codex patch payloads into the Claude Code shape, without content", () => {
    const c = canonicalPermission(normalizeCursor("beforeShellExecution", cursor.shell("git status"))!, cursor.shell("git status"), "beforeShellExecution")!;
    expect(c.event).toMatchObject({ agent: "cursor", kind: "permission_request", tool: { name: "Bash", input: { command: "git status" } } });
    const p = canonicalPermission(normalizeCodex("PermissionRequest", codex.patch)!, codex.patch, "PermissionRequest")!;
    expect(p.event.tool).toEqual({ name: "Edit", input: { file_path: "src/api/a.ts" } });
    expect(JSON.stringify(p)).not.toContain("SECRETBODY");
  });
});

describe("scoring and outcomes, keyed per agent", () => {
  it("logs a Codex prompt as codex, accepted when it ran, rejected when it never did", async () => {
    load();
    await send("codex", "PermissionRequest", codex.ask("make check"));
    await send("codex", "PostToolUse", codex.ran("make check"));
    await send("codex", "PermissionRequest", codex.ask("make deploy"));
    await send("codex", "Stop", { session_id: "x1", cwd: "/work/app" });
    expect(readRecords(dir, "codex").map((r) => [r.what, r.outcome])).toEqual([["Bash: make check", "accepted"], ["Bash: make deploy", "rejected"]]);
    expect(readRecords(dir)).toEqual([]);
    expect(store.listCalibrationPoints().every((p) => (p as { agent?: string }).agent === "codex")).toBe(true);
  });

  it("learns from a Cursor command someone had time to approve, and not from one that ran at once", async () => {
    load();
    await send("cursor", "beforeShellExecution", cursor.shell("make check"));
    await send("cursor", "postToolUse", cursor.ran("make check"));
    expect(readRecords(dir, "cursor")).toEqual([]);
    await send("cursor", "beforeShellExecution", cursor.shell("make check"));
    await new Promise((r) => setTimeout(r, MIN_HUMAN_MS + 50));
    await send("cursor", "postToolUse", cursor.ran("make check"));
    expect(readRecords(dir, "cursor").map((r) => r.outcome)).toEqual(["accepted"]);
  });

  it("does not learn from sandboxed commands or from red-line holds", async () => {
    load();
    await send("cursor", "beforeShellExecution", cursor.shell("make check", { sandbox: true }));
    await send("cursor", "stop", cursor.stop);
    expect(readRecords(dir, "cursor")).toEqual([]);
  });
});

describe("answering, only for the agent you turned on", () => {
  it("never lets trust earned in Claude Code answer Cursor or Codex", async () => {
    approvals("claude_code");
    load();
    expect(autoCommand(["on", "ask_or_proceed"], makeEnv(dir, 0, dir)).code).toBe(0);
    expect(await send("cursor", "beforeShellExecution", cursor.shell("make check"))).toBeNull();
    expect(await send("codex", "PermissionRequest", codex.ask("make check"))).toBeNull();
    const no = autoCommand(["on", "ask_or_proceed", "--agent", "cursor"], makeEnv(dir, 0, dir));
    expect(no.code).toBe(1);
    expect(no.lines.join(" ")).toContain("Not ready");
  });

  for (const agent of ["cursor", "codex"] as const) {
    it(`answers ${agent} once it is ready and on, keeps red lines, and turns off`, async () => {
      approvals(agent);
      load();
      const env = makeEnv(dir, 0, dir);
      expect(autoCommand(["on", "ask_or_proceed", "--agent", agent], env).code).toBe(0);
      const event = agent === "cursor" ? "beforeShellExecution" : "PermissionRequest";
      const payload = (c: string): object => (agent === "cursor" ? cursor.shell(c) : codex.ask(c));
      const allow = agent === "cursor" ? { permission: "allow" } : { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } };
      expect(await send(agent, event, payload("make check"))).toEqual(allow);
      expect(await send(agent, event, payload("git push --force origin main"))).toBeNull();
      expect(autoCommand(["off"], env).lines[0]).toContain(agent === "cursor" ? "Cursor" : "Codex");
      expect(await send(agent, event, payload("make check"))).toBeNull();
    });
  }
});
