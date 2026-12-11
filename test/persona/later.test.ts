/** A day later: kept, edited, reverted or deleted, by whom, in line counts. */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildSettings } from "../../src/cli/init.js";
import { openStore, type Store } from "../../src/daemon/store.js";
import { checkDue } from "../../src/persona/later.js";
import type { AgentEvent, EventKind } from "../../src/shared/schema.js";
import { consult } from "../../src/v3/consult.js";
import { buildModel, predict } from "../../src/v3/model.js";
import type { V3Record } from "../../src/v3/record.js";
import { tempHome } from "../cli/helpers.js";

let t: ReturnType<typeof tempHome>;
let store: Store;
let root: string;
afterEach(() => {
  store?.close();
  t?.cleanup();
});

const DAY = 86_400_000;
const START = Date.now() - 60_000;
const git = (...args: string[]): void => void execFileSync("git", ["-C", root, "-c", "user.name=u", "-c", "user.email=u@example.invalid", "-c", "commit.gpgsign=false", ...args], { stdio: "ignore" });
const file = (name: string, text: string): void => writeFileSync(join(root, name), text);
const AGENT_TEXT = "export const one = 1;\nexport const two = 2;\nexport const three = 3;\n";

function setUp(): void {
  t = tempHome();
  root = join(t.home, "code", "app");
  mkdirSync(root, { recursive: true });
  git("init", "-q");
  for (const f of ["kept.ts", "edited.ts", "reverted.ts", "gone.ts"]) file(f, "export const zero = 0;\n");
  git("add", ".");
  git("commit", "-qm", "start");
  store = openStore(t.env.dbPath);
  store.saveSettings(buildSettings(undefined, [], [root]));
}

let n = 0;
async function hook(kind: EventKind, secs: number, tool?: { name: string; input: Record<string, unknown> }, prompt?: string): Promise<string> {
  const id = `e${++n}`;
  const event: AgentEvent = { id, agent: "claude_code", kind, sessionId: "s1", timestamp: new Date(START + secs * 1000).toISOString(), cwd: root, repo: "app", ...(tool ? { tool } : {}) };
  await consult({ store }, { event, raw: { ...(tool ? { tool_input: tool.input } : {}), ...(prompt ? { prompt } : {}) }, info: { repo: "app", root }, existing: { action: "allow" } });
  return `v3:${id}`;
}

/** The agent writes each file once, then finishes. */
async function turn(files: string[]): Promise<string[]> {
  await hook("prompt_submit", 0, undefined, "add the constants");
  const ids: string[] = [];
  for (const [i, f] of files.entries()) {
    ids.push(await hook("pre_tool", 1 + i, { name: "Write", input: { file_path: join(root, f), content: AGENT_TEXT } }));
    file(f, AGENT_TEXT);
  }
  await hook("stop", 30);
  return ids;
}

describe("the 24-hour outcome", () => {
  it("kept, edited, reverted and deleted, with line counts only", async () => {
    setUp();
    const [kept, edited, reverted, gone] = await turn(["kept.ts", "edited.ts", "reverted.ts", "gone.ts"]);
    expect(checkDue(store, new Date(START + DAY / 2))).toBe(0);

    git("add", "kept.ts", "edited.ts");
    git("commit", "-qm", "the agent's work", "-m", "Co-Authored-By: Claude <noreply@anthropic.com>");
    file("edited.ts", "export const one = 1;\nexport const two = 22;\nexport const three = 3;\n");
    git("add", "edited.ts");
    git("commit", "-qm", "fix two");
    file("reverted.ts", "export const zero = 0;\n");
    rmSync(join(root, "gone.ts"));

    expect(checkDue(store, new Date(START + DAY + 60_000))).toBeGreaterThanOrEqual(4);
    expect(store.getV3(kept!)!.after).toMatchObject({ status: "kept", lines: 3, kept: 3 });
    expect(store.getV3(kept!)!.after!.by).toBeUndefined();
    expect(store.getV3(edited!)!.after).toMatchObject({ status: "edited", by: "user", lines: 3, kept: 2, userCommits: 1, agentCommits: 0 });
    expect(store.getV3(reverted!)!.after).toMatchObject({ status: "reverted", by: "user", kept: 0 });
    expect(store.getV3(gone!)!.after).toMatchObject({ status: "deleted", by: "user" });
    // Counts and hashes: none of the file's text is on any record.
    expect(JSON.stringify(store.listV3())).not.toContain("export const");
    // Once answered it isn't looked at again.
    expect(checkDue(store, new Date(START + 2 * DAY))).toBe(0);
  });

  it("a later change by an agent's commit is the agent's", async () => {
    setUp();
    const [a] = await turn(["kept.ts"]);
    file("kept.ts", "export const one = 100;\n");
    git("add", "kept.ts");
    git("commit", "-qm", "rework", "-m", "Co-Authored-By: Claude <noreply@anthropic.com>");
    checkDue(store, new Date(START + DAY + 60_000));
    expect(store.getV3(a!)!.after).toMatchObject({ by: "agent", agentCommits: 1 });
  });

  it("only in repos you included", async () => {
    setUp();
    store.saveSettings(buildSettings(undefined, [], []));
    const [a] = await turn(["kept.ts"]);
    expect(store.getV3(a!)!.touched).toBeUndefined();
  });
});

describe("what the model makes of it", () => {
  const NOW = new Date("2026-06-10T09:00:00.000Z");
  const rec = (i: number, after?: V3Record["after"]): V3Record => ({ id: `r${i}`, kind: "approach", ts: new Date(NOW.getTime() - DAY).toISOString(), context: "edited: src/a.ts", features: {}, options: ["proceed", "check"], choice: "proceed", source: "live", weight: 2, ...(after ? { after } : {}) });
  const after = (status: "kept" | "reverted", by?: "user" | "agent"): V3Record["after"] => ({ status, ...(by ? { by } : {}), lines: 3, kept: status === "kept" ? 3 : 0, userCommits: 0, agentCommits: 0, at: NOW.toISOString() });
  const p = (records: V3Record[]) => predict(buildModel(records), { kind: "approach", context: "edited: src/a.ts", ts: NOW.toISOString() });

  it("'said yes, later reverted' counts apart from 'said yes, kept', and only when they did the reverting", () => {
    const kept = p(Array.from({ length: 8 }, (_, i) => rec(i, after("kept"))));
    const taken = p(Array.from({ length: 8 }, (_, i) => rec(i, after("reverted", "user"))));
    const agents = p(Array.from({ length: 8 }, (_, i) => rec(i, after("reverted", "agent"))));
    expect(taken.pCheck).toBeGreaterThan(kept.pCheck);
    expect(taken.prior.later).toEqual({ n: 8, regretted: 8 });
    expect(taken.prior.kindCheck).toBe(0);
    expect(agents.prior.later).toBeUndefined();
  });
});
