import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLAUDE_MCP_ADD, mcpCommand, offerMcp } from "../src/cli/mcp.js";
import { appendRecord, setMode } from "../src/daemon/autoAnswer.js";
import type { ScoringEngine } from "../src/daemon/localScoring.js";
import { openStore } from "../src/daemon/store.js";
import type { LlmClient } from "../src/engine/llm.js";
import { makeRepo, tempHome } from "./cli/helpers.js";

const engine = (p: number): ScoringEngine => ({
  version: "t",
  score: async (input) =>
    Object.fromEntries(
      Object.entries(input.questions).map(([k, q]) => [k, q.type === "choice" ? { type: "choice", distribution: Object.fromEntries(q.options.map((o, i) => [o, i === 0 ? p : (1 - p) / (q.options.length - 1)])) } : { type: "noul", p }]),
    ) as never,
});
const llm: LlmClient = { complete: async () => '{"p_object":0.2}' };

let t: ReturnType<typeof tempHome>;
let cwd: string;

beforeEach(() => {
  t = tempHome();
  cwd = makeRepo(t.home, "app");
  const store = openStore(t.env.dbPath);
  store.saveSettings({ userId: "local", confidenceThreshold: 0.9, preferAskOverGuess: true, redLines: [{ kind: "action", action: "force_push" }, { kind: "path", glob: "db/schema.sql" }], escalation: { desktop: false }, shareAnonymousDecisions: false, includedRepos: [cwd] });
  store.close();
});
afterEach(() => t.cleanup());

/** One request per line in, one reply per request out. */
async function talk(messages: (object | string)[], p = 0.99): Promise<Record<string, any>[]> {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks: string[] = [];
  output.on("data", (c) => chunks.push(String(c)));
  input.end(messages.map((m) => (typeof m === "string" ? m : JSON.stringify(m))).join("\n") + "\n");
  expect(await mcpCommand([], t.env, { input, output, scoring: engine(p), llm, cwd })).toBe(0);
  return chunks.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
const call = (args: object, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "judge", arguments: args } });
const judged = async (args: object, p?: number) => (await talk([call(args)], p))[0]!.result.structuredContent;

const history = (what: string, n = 20) => {
  for (let i = 0; i < n; i++) appendRecord(t.env.personifyDir, { ts: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), type: "ask_or_proceed", tool: "Bash", what, p: 0.9, threshold: 0.9, outcome: "accepted", live: false, mode: "default" });
};

describe("the MCP server", () => {
  it("initializes, lists one tool and ignores notifications", async () => {
    const replies = await talk([
      { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { jsonrpc: "2.0", id: 2, method: "resources/list" },
    ]);
    expect(replies.map((r) => r.id)).toEqual([0, 1, 2]);
    expect(replies[0]!.result).toMatchObject({ protocolVersion: "2025-03-26", capabilities: { tools: {} } });
    expect(replies[1]!.result.tools.map((x: { name: string }) => x.name)).toEqual(["judge"]);
    expect(replies[2]!.error.code).toBe(-32601);
  });

  it("says how to fix a bad request, and survives a bad line", async () => {
    const replies = await talk(["not json", call({ command: "ls", done_summary: "done" }, 1), call({ question: "Which?" }, 2)]);
    expect(replies[0]!.error.code).toBe(-32700);
    expect(replies[1]!.result).toMatchObject({ isError: true });
    expect(replies[1]!.result.content[0].text).toContain("exactly one of");
    expect(replies[2]!.result.content[0].text).toContain("options");
  });
});

describe("judge", () => {
  it("holds red lines and destructive commands whatever the score", async () => {
    for (const command of ["git push --force origin main", "rm -rf build"]) {
      expect(await judged({ command })).toMatchObject({ verdict: "hold", confidence: 1 });
    }
    expect(await judged({ diff_summary: "add a column", paths: ["db/schema.sql"] })).toMatchObject({ verdict: "hold" });
  });

  it("acts on a command only when sure AND the user turned that kind on", async () => {
    history("Bash: git status");
    const before = await judged({ command: "git status" });
    expect(before.verdict).toBe("ask");
    expect(before.reason).toContain("haven't turned on");
    expect(before.evidence[0]).toBe("Approved this action 20 of 20 times before.");

    const store = openStore(t.env.dbPath);
    setMode(store, "ask_or_proceed", "auto");
    store.close();
    expect(await judged({ command: "git status" })).toMatchObject({ verdict: "act" });
    // never seen: a middling score is not the user's word
    expect((await judged({ command: "curl https://example.com" }, 0.5)).verdict).toBe("ask");
  });

  it("answers the other shapes, and records nothing", async () => {
    const count = () => {
      const s = openStore(t.env.dbPath);
      const n = [s.listDecisions().length, s.listBehaviour({}).length, s.listWork().length, s.listCalibrationPoints().length];
      s.close();
      return n;
    };
    const q = await judged({ question: "Which test runner should I use?", options: ["vitest", "jest"] });
    expect(q).toMatchObject({ verdict: "ask", choice: "vitest" });
    expect((await judged({ done_summary: "Added the endpoint and the tests pass." })).verdict).toBe("ask");
    expect((await judged({ diff_summary: "moved logic into the handler", paths: ["src/api/orders.ts"] })).verdict).toBe("ask");
    expect(count()).toEqual([0, 0, 0, 0]);
  });
});

describe("judge: risk and approach", () => {
  it("never says act: a choice is held only on their own record of pushing back, else asked", async () => {
    // No record yet: even a sure model only gets "ask".
    expect(await judged({ approach: "Replace the queue with a new event bus" }, 0.99)).toMatchObject({ verdict: "ask" });
    const store = openStore(t.env.dbPath);
    store.setKv("choice_record", JSON.stringify([{ repo: "app", kind: "risk", n: 12, bad: 11 }]));
    store.close();
    const held = await judged({ risk: "Force the migration onto the shared staging database", repo: "app" }, 0.99);
    expect(held.verdict).toBe("hold"); // destructive wording is held outright
    const r = await judged({ risk: "Upgrade the framework to the next major version across the app", repo: "app" }, 0.99);
    expect(r.verdict).toBe("hold"); // their record: pushed back on 11 of 12, and the model agrees
    expect(r.evidence[0]).toContain("11 of 12");
    expect((await judged({ risk: "Upgrade the framework to the next major version across the app", repo: "app" }, 0.5)).verdict).toBe("ask");
  });
  it("a record of letting choices stand does not unlock acting", async () => {
    const store = openStore(t.env.dbPath);
    store.setKv("choice_record", JSON.stringify([{ kind: "approach", n: 30, bad: 0 }]));
    store.close();
    const r = await judged({ approach: "Add a helper function in the same file" }, 0.01);
    expect(r.verdict).toBe("ask");
    expect(r.reason).toContain("isn't turned on");
  });
  it("is one shape at a time, and the tool lists both", async () => {
    const replies = await talk([call({ risk: "push to main", approach: "use a queue" }, 1), { jsonrpc: "2.0", id: 2, method: "tools/list" }]);
    expect(replies[0]!.result).toMatchObject({ isError: true });
    expect(Object.keys(replies[1]!.result.tools[0].inputSchema.properties)).toEqual(expect.arrayContaining(["risk", "approach"]));
  });
});

describe("the setup question", () => {
  const io = (yes: boolean, out: string[]) => ({ print: (l = "") => void out.push(l), ask: async () => "", eof: () => false, confirm: async () => yes, close: () => {} });

  it("changes nothing unless the user says yes", async () => {
    const ran: string[][] = [];
    await offerMcp(io(false, []), { claude_code: true }, (a) => void ran.push(a));
    expect(ran).toEqual([]);
  });

  it("registers Claude Code and shows the lines for the others", async () => {
    const ran: string[][] = [];
    const out: string[] = [];
    await offerMcp(io(true, out), { claude_code: true, codex: true }, (a) => void ran.push(a));
    expect(ran).toEqual([CLAUDE_MCP_ADD]);
    expect(out.join("\n")).toContain("[mcp_servers.personify]");
    expect(out.join("\n")).not.toContain("Cursor");
  });
});
