import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseTranscriptText,
  parseTranscriptFile,
  findTranscriptFiles,
} from "../src/ingest/claudeTranscripts.js";

const FIXTURE_DIR = fileURLToPath(new URL("./fixtures/transcripts/", import.meta.url));
const fixture = (name: string): string => join(FIXTURE_DIR, name);

const SESSION_ID = "sess-alpha-0001";
const CWD = "/home/test/proj-alpha";
const REPO = "proj-alpha";

describe("parseTranscriptText / simple.jsonl", () => {
  it("returns the four expected turns in order", async () => {
    const turns = await parseTranscriptFile(fixture("simple.jsonl"));
    expect(turns).toHaveLength(4);
    expect(turns.map((t) => t.uuid)).toEqual(["s-u1", "s-a1", "s-u2", "s-a2"]);
    expect(turns.map((t) => t.role)).toEqual(["user", "assistant", "user", "assistant"]);
  });

  it("captures the human prompt as a human turn", async () => {
    const [prompt] = await parseTranscriptFile(fixture("simple.jsonl"));
    expect(prompt).toEqual({
      sessionId: SESSION_ID,
      uuid: "s-u1",
      timestamp: "2026-03-01T10:00:00.000Z",
      role: "user",
      text: "Add a health check endpoint to the server",
      toolUses: [],
      toolResults: [],
      isHuman: true,
      cwd: CWD,
      repo: REPO,
    });
  });

  it("extracts text and tool_use from the assistant turn, excluding thinking", async () => {
    const turns = await parseTranscriptFile(fixture("simple.jsonl"));
    const assistant = turns[1];
    expect(assistant.role).toBe("assistant");
    expect(assistant.isHuman).toBe(false);
    expect(assistant.text).toBe("I'll check the existing routes first.");
    expect(assistant.text).not.toContain("should look at the existing layout");
    expect(assistant.toolUses).toEqual([
      { id: "toolu_s01", name: "Bash", input: { command: "ls src" } },
    ]);
    expect(assistant.toolResults).toEqual([]);
  });

  it("treats a tool_result user line as non-human with toolResults populated", async () => {
    const turns = await parseTranscriptFile(fixture("simple.jsonl"));
    const toolResultTurn = turns[2];
    expect(toolResultTurn.role).toBe("user");
    expect(toolResultTurn.isHuman).toBe(false);
    expect(toolResultTurn.toolResults).toEqual([
      { toolUseId: "toolu_s01", isError: false, content: "server.ts\nroutes.ts" },
    ]);
    expect(toolResultTurn.toolUses).toEqual([]);
  });

  it("parses the closing assistant text turn", async () => {
    const turns = await parseTranscriptFile(fixture("simple.jsonl"));
    const last = turns[3];
    expect(last.isHuman).toBe(false);
    expect(last.text).toBe(
      "The routes live in routes.ts, so I will add a GET /health handler there.",
    );
    expect(last.toolUses).toEqual([]);
    expect(last.timestamp).toBe("2026-03-01T10:00:09.000Z");
  });
});

describe("parseTranscriptText / question.jsonl", () => {
  it("returns five turns with the expected human flags", async () => {
    const turns = await parseTranscriptFile(fixture("question.jsonl"));
    expect(turns).toHaveLength(5);
    expect(turns.map((t) => t.isHuman)).toEqual([true, false, true, false, false]);
  });

  it("keeps the assistant's text question", async () => {
    const turns = await parseTranscriptFile(fixture("question.jsonl"));
    expect(turns[1].role).toBe("assistant");
    expect(turns[1].text).toBe("Should I use Redis or an in-memory cache?");
    expect(turns[1].toolUses).toEqual([]);
  });

  it("captures the user's free-text answer as a human turn", async () => {
    const turns = await parseTranscriptFile(fixture("question.jsonl"));
    expect(turns[2].isHuman).toBe(true);
    expect(turns[2].role).toBe("user");
    expect(turns[2].text).toBe("in-memory is fine");
    expect(turns[2].toolResults).toEqual([]);
  });

  it("captures the AskUserQuestion tool_use with its structured input", async () => {
    const turns = await parseTranscriptFile(fixture("question.jsonl"));
    const ask = turns[3];
    expect(ask.role).toBe("assistant");
    expect(ask.isHuman).toBe(false);
    expect(ask.toolUses).toEqual([
      {
        id: "toolu_ask1",
        name: "AskUserQuestion",
        input: {
          questions: [
            {
              question: "Which eviction policy should the cache use?",
              options: [{ label: "LRU" }, { label: "TTL only" }],
            },
          ],
        },
      },
    ]);
  });

  it("treats the AskUserQuestion answer as a tool_result, not a human turn", async () => {
    const turns = await parseTranscriptFile(fixture("question.jsonl"));
    const answer = turns[4];
    expect(answer.isHuman).toBe(false);
    expect(answer.toolResults).toEqual([
      {
        toolUseId: "toolu_ask1",
        isError: false,
        content:
          'User has answered your questions: "Which eviction policy should the cache use?"="LRU". You can now continue with the user\'s answers in mind.',
      },
    ]);
    expect(answer.text).toBe("");
  });
});

describe("parseTranscriptText / correction.jsonl", () => {
  it("returns five turns with the expected human flags", async () => {
    const turns = await parseTranscriptFile(fixture("correction.jsonl"));
    expect(turns).toHaveLength(5);
    expect(turns.map((t) => t.isHuman)).toEqual([true, false, false, false, true]);
  });

  it("records the npm install Bash tool_use that the user later objects to", async () => {
    const turns = await parseTranscriptFile(fixture("correction.jsonl"));
    const install = turns[1];
    expect(install.text).toBe("I'll pull in lodash for the date helper.");
    expect(install.toolUses).toEqual([
      { id: "toolu_c01", name: "Bash", input: { command: "npm install lodash" } },
    ]);
  });

  it("marks the tool_result for the install as non-human", async () => {
    const turns = await parseTranscriptFile(fixture("correction.jsonl"));
    expect(turns[2].isHuman).toBe(false);
    expect(turns[2].toolResults).toEqual([{ toolUseId: "toolu_c01", isError: false, content: "added 1 package in 2s" }]);
  });

  it("captures the user's correction as the final human turn", async () => {
    const turns = await parseTranscriptFile(fixture("correction.jsonl"));
    const correction = turns[4];
    expect(correction.role).toBe("user");
    expect(correction.isHuman).toBe(true);
    expect(correction.text).toBe("no, don't add a dependency, use the stdlib instead");
    expect(correction.timestamp).toBe("2026-03-01T11:00:20.000Z");
    expect(correction.cwd).toBe(CWD);
    expect(correction.repo).toBe(REPO);
  });
});

describe("parseTranscriptText / noise.jsonl", () => {
  let turns: Awaited<ReturnType<typeof parseTranscriptFile>>;

  beforeAll(async () => {
    turns = await parseTranscriptFile(fixture("noise.jsonl"));
  });

  it("yields only the one real human prompt as a human turn", () => {
    const human = turns.filter((t) => t.isHuman);
    expect(human).toHaveLength(1);
    expect(human[0].text).toBe("Please write a README section for the health endpoint.");
    expect(human[0].uuid).toBe("n-real-1");
  });

  it("skips skippable line kinds, sidechain lines, and malformed lines", () => {
    const texts = turns.map((t) => t.text).join("\n");
    expect(texts).not.toContain("subagent chatter");
    expect(texts).not.toContain("queued follow-up");
    expect(texts).not.toContain("Conversation compacted");
    expect(texts).not.toContain("truncated and not valid json");
    expect(turns.some((t) => t.uuid === "n-side-1")).toBe(false);
    expect(turns.some((t) => t.uuid === "n-snap-1")).toBe(false);
    expect(turns.some((t) => t.uuid === "n-att-1")).toBe(false);
    expect(turns.some((t) => t.uuid === "n-sys-1")).toBe(false);
  });

  it("does not treat meta, command, local-command, or system-reminder user lines as human prompts", () => {
    for (const uuid of ["n-meta-1", "n-cmd-1", "n-lcs-1", "n-sr-1"]) {
      const match = turns.find((t) => t.uuid === uuid);
      if (match) {
        expect(match.isHuman).toBe(false);
      }
    }
  });

  it("keeps the real prompt's session, cwd, and repo metadata", () => {
    const real = turns.find((t) => t.uuid === "n-real-1");
    expect(real).toBeDefined();
    expect(real?.sessionId).toBe(SESSION_ID);
    expect(real?.timestamp).toBe("2026-03-01T12:00:12.000Z");
    expect(real?.cwd).toBe(CWD);
    expect(real?.repo).toBe(REPO);
  });
});

describe("parseTranscriptText tolerance", () => {
  it("returns an empty array for empty or blank input without throwing", () => {
    expect(parseTranscriptText("")).toEqual([]);
    expect(parseTranscriptText("\n\n   \n")).toEqual([]);
  });

  it("returns an empty array for input that is entirely malformed without throwing", () => {
    expect(() => parseTranscriptText("{not json\n[1,2\nnull\n")).not.toThrow();
    expect(parseTranscriptText("{not json\n[1,2\nnull\n")).toEqual([]);
  });

  it("parses valid lines around a malformed line", () => {
    const valid = JSON.stringify({
      type: "user",
      message: { role: "user", content: "still here" },
      sessionId: SESSION_ID,
      uuid: "t-1",
      timestamp: "2026-03-01T13:00:00.000Z",
      cwd: CWD,
      isSidechain: false,
    });
    const turns = parseTranscriptText(`${valid}\n{"type":"user","message":\n${valid}\n`);
    expect(turns.map((t) => t.text)).toEqual(["still here", "still here"]);
  });
});

describe("findTranscriptFiles", () => {
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "personify-transcripts-"));
    await mkdir(join(root, "proj-a", "nested"), { recursive: true });
    await mkdir(join(root, "proj-b"), { recursive: true });
    await writeFile(join(root, "proj-a", "s1.jsonl"), "");
    await writeFile(join(root, "proj-a", "readme.txt"), "not a transcript");
    await writeFile(join(root, "proj-a", "nested", "deep.jsonl"), "");
    await writeFile(join(root, "proj-b", "s2.jsonl"), "");
    await writeFile(join(root, "top.jsonl"), "");
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("returns only *.jsonl files exactly one directory level below the root", async () => {
    const files = await findTranscriptFiles(root);
    expect([...files].map((f) => resolve(f)).sort()).toEqual(
      [join(root, "proj-a", "s1.jsonl"), join(root, "proj-b", "s2.jsonl")]
        .map((f) => resolve(f))
        .sort(),
    );
  });

  it("skips non-.jsonl files and files nested deeper than one level", async () => {
    const files = await findTranscriptFiles(root);
    expect(files.some((f) => f.endsWith("readme.txt"))).toBe(false);
    expect(files.some((f) => f.endsWith("deep.jsonl"))).toBe(false);
    expect(files.some((f) => f.endsWith("top.jsonl"))).toBe(false);
  });
});

// ─── inline lines: human classification and permission parsing ───────

function userLine(uuid: string, content: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "user",
    message: { role: "user", content },
    sessionId: SESSION_ID,
    uuid,
    timestamp: "2026-03-02T09:00:00.000Z",
    cwd: CWD,
    isSidechain: false,
    ...extra,
  });
}

function toolResultLine(uuid: string, toolUseId: string, extra: Record<string, unknown> = {}): string {
  return userLine(uuid, [{ type: "tool_result", tool_use_id: toolUseId, content: "ok", is_error: false }], extra);
}

describe("parseTranscriptText / isHuman classification", () => {
  it.each([
    ["<task-notification", "<task-notification>\n<task-id>abc</task-id>\n</task-notification>"],
    ["<bash-input", "<bash-input>ls -la</bash-input>"],
    ["<bash-stdout", "<bash-stdout>file.txt</bash-stdout>"],
    ["<bash-stderr", "<bash-stderr>warning: deprecated</bash-stderr>"],
    ["<user-prompt-submit-hook", "<user-prompt-submit-hook>blocked by policy</user-prompt-submit-hook>"],
    ["Caveat:", "Caveat: The messages below were generated by the user while running local commands."],
  ])("marks text starting with %s as non-human", (_prefix, text) => {
    const turns = parseTranscriptText(userLine("nh-1", text));
    expect(turns).toHaveLength(1);
    expect(turns[0]?.role).toBe("user");
    expect(turns[0]?.isHuman).toBe(false);
  });

  it("keeps '[Request interrupted by user' text as a human turn", () => {
    const turns = parseTranscriptText(userLine("i-1", "[Request interrupted by user for tool use]"));
    expect(turns).toHaveLength(1);
    expect(turns[0]?.isHuman).toBe(true);
    expect(turns[0]?.text).toBe("[Request interrupted by user for tool use]");
  });
});

describe("parseTranscriptText / permission decisions", () => {
  it("parses a string source from top-level permissionDecision onto the tool result", () => {
    const turns = parseTranscriptText(
      toolResultLine("pm-1", "toolu_pm1", {
        permissionDecision: { decision: "accept", source: "user_temporary" },
      }),
    );
    expect(turns).toHaveLength(1);
    expect(turns[0]?.toolResults).toEqual([
      {
        toolUseId: "toolu_pm1",
        isError: false,
        content: "ok",
        permission: { decision: "accept", source: "user_temporary" },
      },
    ]);
  });

  it("parses an object source, using its type field, from top-level permissionDecision", () => {
    const turns = parseTranscriptText(
      toolResultLine("pm-2", "toolu_pm2", {
        permissionDecision: { decision: "reject", source: { type: "user_reject" } },
      }),
    );
    expect(turns[0]?.toolResults[0]?.permission).toEqual({ decision: "reject", source: "user_reject" });
  });

  it.each(["ask", "allow"])("ignores permissionDecision when decision is %j", (decision) => {
    const turns = parseTranscriptText(
      toolResultLine("pm-3", "toolu_pm3", {
        permissionDecision: { decision, source: "user_temporary" },
      }),
    );
    expect(turns).toHaveLength(1);
    expect(turns[0]?.toolResults).toHaveLength(1);
    expect(turns[0]?.toolResults[0]?.permission).toBeUndefined();
  });
});

// ─── session-continuation and slash-command boilerplate is not human ─

describe("parseTranscriptText / continuation and command boilerplate", () => {
  it.each([
    [
      "session continuation summary",
      "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier work.",
    ],
    [
      "session continuation summary with leading whitespace",
      "  This session is being continued from a previous conversation that ran out of context.",
    ],
    [
      "command-message slash command",
      "<command-message>doctor</command-message>\n<command-name>/doctor</command-name>",
    ],
  ])("marks the %s line as non-human", (_label, text) => {
    const turns = parseTranscriptText(userLine("boiler-1", text));
    expect(turns).toHaveLength(1);
    expect(turns[0]?.role).toBe("user");
    expect(turns[0]?.isHuman).toBe(false);
  });
});

// ─── maxToolResultChars (default 600; larger only for the offline ceiling test) ──

describe("parseTranscriptText / maxToolResultChars", () => {
  const resultLine = (content: string): string =>
    JSON.stringify({
      type: "user",
      sessionId: SESSION_ID,
      uuid: "cap-1",
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: CWD,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t-cap", content }] },
    });
  const contentOf = (text: string, opts?: Parameters<typeof parseTranscriptText>[1]): string | undefined =>
    parseTranscriptText(resultLine(text), opts)[0]?.toolResults[0]?.content;

  it("caps tool_result content at 600 chars by default", () => {
    expect(contentOf("a".repeat(700))).toHaveLength(600);
    expect(contentOf("a".repeat(700), {})).toHaveLength(600);
  });

  it("keeps content of exactly the default cap unchanged", () => {
    expect(contentOf("b".repeat(600))).toBe("b".repeat(600));
  });

  it("raises the cap to 2000 chars when maxToolResultChars is 2000", () => {
    expect(contentOf("c".repeat(1500), { maxToolResultChars: 2000 })).toHaveLength(1500);
    expect(contentOf("c".repeat(2500), { maxToolResultChars: 2000 })).toHaveLength(2000);
  });

  it("still caps at 600 when a larger value is not requested, even for long input", () => {
    expect(contentOf("c".repeat(1500))).toHaveLength(600);
  });

  it("leaves content shorter than the cap untouched, with or without the option", () => {
    const short = "short result text: 3 tests passed";
    expect(contentOf(short)).toBe(short);
    expect(contentOf(short, { maxToolResultChars: 2000 })).toBe(short);
  });

  it("keeps the head of the content when truncating", () => {
    const text = `HEAD-MARK ${"x".repeat(1000)}`;
    expect(contentOf(text, { maxToolResultChars: 2000 })?.startsWith("HEAD-MARK")).toBe(true);
    expect(contentOf(text)?.startsWith("HEAD-MARK")).toBe(true);
  });

  it("applies the cap to array-form tool_result content too", () => {
    const line = JSON.stringify({
      type: "user",
      sessionId: SESSION_ID,
      uuid: "cap-2",
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: CWD,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t-arr", content: [{ type: "text", text: "d".repeat(900) }] }],
      },
    });
    expect(parseTranscriptText(line)[0]?.toolResults[0]?.content).toHaveLength(600);
    expect(parseTranscriptText(line, { maxToolResultChars: 2000 })[0]?.toolResults[0]?.content).toHaveLength(900);
  });
});

describe("isQuestion (shared Turn)", () => {
  const line = (content: unknown) =>
    JSON.stringify({ type: "assistant", sessionId: "s", uuid: "u", timestamp: "2026-01-01T00:00:00Z", cwd: "/x/repo", message: { content } });
  it("flags AskUserQuestion and trailing-question text, not plain statements", () => {
    const ask = parseTranscriptText(line([{ type: "tool_use", id: "1", name: "AskUserQuestion", input: {} }]));
    const q = parseTranscriptText(line([{ type: "text", text: "Should I proceed?" }]));
    const st = parseTranscriptText(line([{ type: "text", text: "Done." }]));
    expect(ask[0]?.isQuestion).toBe(true);
    expect(q[0]?.isQuestion).toBe(true);
    expect(st[0]?.isQuestion).toBeUndefined();
  });
});
