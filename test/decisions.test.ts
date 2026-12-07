import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { parseTranscriptText, type ParsedTurn as Turn } from "../src/ingest/claudeTranscripts.js";
import { extractDecisions, extractDecisionsBySession, extractionStats, redactSummary } from "../src/ingest/decisions.js";
import type { Decision } from "../src/shared/schema.js";

const FIXTURE_DIR = fileURLToPath(new URL("./fixtures/transcripts/", import.meta.url));
const fixtureTurns = (name: string): Turn[] =>
  parseTranscriptText(readFileSync(join(FIXTURE_DIR, name), "utf8"));

const CWD = "/home/test/proj-alpha";
const REPO = "proj-alpha";
const SESSION = "sess-synth-0001";
const TS = "2026-03-01T10:00:00.000Z";

function human(uuid: string, text: string, extra: Partial<Turn> = {}): Turn {
  return {
    sessionId: SESSION,
    uuid,
    timestamp: TS,
    role: "user",
    text,
    toolUses: [],
    toolResults: [],
    isHuman: true,
    cwd: CWD,
    repo: REPO,
    ...extra,
  };
}

function assistant(uuid: string, text: string, toolUses: Turn["toolUses"] = []): Turn {
  return {
    sessionId: SESSION,
    uuid,
    timestamp: TS,
    role: "assistant",
    text,
    toolUses,
    toolResults: [],
    isHuman: false,
    cwd: CWD,
    repo: REPO,
  };
}

function toolResultTurn(uuid: string, toolUseId: string, content: string, isError = false): Turn {
  return {
    sessionId: SESSION,
    uuid,
    timestamp: TS,
    role: "user",
    text: "",
    toolUses: [],
    toolResults: [{ toolUseId, isError, content }],
    isHuman: false,
    cwd: CWD,
    repo: REPO,
  };
}

// ─── (1) redactSummary ────────────────────────────────────────────────

describe("redactSummary", () => {
  it("replaces fenced code blocks with [code]", () => {
    const out = redactSummary("Run this:\n```bash\nrm -rf build\n```\ndone");
    expect(out).toContain("[code]");
    expect(out).not.toContain("rm -rf");
    expect(out).toBe("Run this: [code] done");
  });

  it("replaces email addresses with [email]", () => {
    const out = redactSummary("ping dev.person@example.com today");
    expect(out).toBe("ping [email] today");
    expect(out).not.toContain("example.com");
  });

  it("replaces URLs carrying credentials with [url]", () => {
    const out = redactSummary("clone https://user:hunter2@git.example.com/org/repo");
    expect(out).toBe("clone [url]");
    expect(out).not.toContain("hunter2");
  });

  it("reduces plain URLs to their authority", () => {
    expect(redactSummary("see https://example.com/docs/page")).toBe("see example.com");
  });

  it("replaces sk- style keys with [key]", () => {
    const out = redactSummary("use sk-abcdef1234567890 for auth");
    expect(out).toContain("[key]");
    expect(out).not.toContain("sk-abcdef");
  });

  it("replaces ghp_ GitHub tokens with [key]", () => {
    const out = redactSummary("token ghp_abcdefghijklmnopqrstuvwxyz0123");
    expect(out).toBe("token [key]");
    expect(out).not.toContain("ghp_");
  });

  it("reduces absolute posix paths to their basename", () => {
    expect(redactSummary("edit /home/test/proj-alpha/src/server.ts now")).toBe("edit server.ts now");
  });

  it("reduces ~ paths to their basename", () => {
    expect(redactSummary("open ~/code/app/config.json")).toBe("open config.json");
  });

  it("replaces .env paths with [file]", () => {
    const out = redactSummary("open /home/test/proj-alpha/.env please");
    expect(out).toBe("open [file] please");
    expect(out).not.toContain("proj-alpha");
  });

  it("replaces long hex tokens with [token]", () => {
    const out = redactSummary("commit 9f86d081884c7d659a2feaa0c55ad015b2c1f0e4 landed");
    expect(out).toBe("commit [token] landed");
  });

  it("collapses multi-line input to a single line", () => {
    const out = redactSummary("first line\nsecond line\r\n\tthird");
    expect(out).toBe("first line second line third");
    expect(out).not.toMatch(/[\r\n\t]/);
  });

  it("leaves short plain text unchanged", () => {
    expect(redactSummary("in-memory is fine")).toBe("in-memory is fine");
  });

  it("truncates to max length with a trailing ellipsis", () => {
    const long = "word ".repeat(40).trim();
    const out = redactSummary(long);
    expect(out.length).toBeLessThanOrEqual(80);
    expect(out.endsWith("…")).toBe(true);
  });

  it("respects a custom max length", () => {
    const out = redactSummary("alpha beta gamma delta epsilon zeta eta theta", 20);
    expect(out.length).toBeLessThanOrEqual(20);
    expect(out.endsWith("…")).toBe(true);
  });

  it("does not add an ellipsis when text fits exactly", () => {
    const text = "alpha beta gamma";
    expect(redactSummary(text, text.length)).toBe(text);
  });
});

// ─── (2) extractDecisions over existing fixtures ──────────────────────

describe("extractDecisions / question.jsonl", () => {
  const decisions = extractDecisions(fixtureTurns("question.jsonl"));

  it("yields two decisions: a text question and an AskUserQuestion answer", () => {
    expect(decisions).toHaveLength(2);
  });

  it("records the AskUserQuestion answer as chosen LRU with both options", () => {
    const d = decisions.find((x) => x.chosen === "LRU");
    expect(d).toBeDefined();
    expect(d?.options).toEqual(["LRU", "TTL only"]);
    expect(d?.proposed).toBe("LRU");
    expect(d?.signal).toBe("accept");
    expect(d?.chosenBy).toBe("user");
    expect(d?.outcome).toEqual({ status: "kept" });
    expect(d?.timestamp).toBe("2026-03-01T10:00:20.000Z");
  });

  it("records the text question with options containing Redis", () => {
    const d = decisions.find((x) => x.options.includes("Redis"));
    expect(d).toBeDefined();
    expect(d?.proposed).toBe("Redis");
    expect(d?.signal).toBe("answer");
    expect(d?.timestamp).toBe("2026-03-01T10:00:10.000Z");
  });
});

describe("extractDecisions / correction.jsonl", () => {
  const decisions = extractDecisions(fixtureTurns("correction.jsonl"));

  it("yields exactly one correction decision", () => {
    expect(decisions).toHaveLength(1);
  });

  it("records the rejected action with signal correction and reverted outcome", () => {
    const [d] = decisions;
    expect(d?.signal).toBe("correction");
    expect(d?.proposed).toBe("Bash: npm install");
    expect(d?.type).toBe("library_choice");
    expect(d?.outcome.status).toBe("reverted");
    expect(d?.options).toEqual([]);
    expect(d?.chosenBy).toBe("user");
  });
});

describe("extractDecisions / no-decision fixtures", () => {
  it("simple.jsonl yields no decisions", () => {
    expect(extractDecisions(fixtureTurns("simple.jsonl"))).toEqual([]);
  });

  it("noise.jsonl yields no decisions", () => {
    expect(extractDecisions(fixtureTurns("noise.jsonl"))).toEqual([]);
  });
});

// ─── (3) inline synthetic turns ───────────────────────────────────────

describe("extractDecisions / synthetic turns", () => {
  const QUESTION = "Should I use Redis or an in-memory cache?";

  describe("yes/ok replies", () => {
    it.each(["yes", "ok", "sure"])("maps %s to the proposed option", (reply) => {
      const decisions = extractDecisions([
        human("h1", "Add a cache for lookups"),
        assistant("a1", QUESTION),
        human("h2", reply),
      ]);
      expect(decisions).toHaveLength(1);
      expect(decisions[0]?.proposed).toBe("Redis");
      expect(decisions[0]?.chosen).toBe("Redis");
      expect(decisions[0]?.chosen).toBe(decisions[0]?.proposed);
    });
  });

  describe("numbered option replies", () => {
    const LIST = "Which approach should I take?\n1. Use Redis\n2. Use in-memory map";

    it.each(["2", "option 2"])("maps reply %s to the second listed option", (reply) => {
      const decisions = extractDecisions([
        human("h1", "Add a cache for lookups"),
        assistant("a1", LIST),
        human("h2", reply),
      ]);
      expect(decisions).toHaveLength(1);
      expect(decisions[0]?.options).toEqual(["Use Redis", "Use in-memory map"]);
      expect(decisions[0]?.chosen).toBe("Use in-memory map");
    });
  });

  describe("revert signal", () => {
    it("classifies 'actually, revert that' as signal revert", () => {
      const decisions = extractDecisions([
        human("h1", "Add a helper"),
        assistant("a1", "I'll add it.", [{ id: "t1", name: "Edit", input: { file_path: "/home/test/proj-alpha/src/utils.ts" } }]),
        human("h2", "actually, revert that"),
      ]);
      expect(decisions).toHaveLength(1);
      expect(decisions[0]?.signal).toBe("revert");
      expect(decisions[0]?.outcome.status).toBe("reverted");
      expect(decisions[0]?.proposed).toBe("Edit: utils.ts");
    });
  });

  describe("long human replies", () => {
    const longReply = "yes, go with that. " + "The reasoning here is long and detailed. ".repeat(8);

    it("produces a decision for a >300 char reply to a text question", () => {
      expect(longReply.length).toBeGreaterThan(300);
      expect(longReply.length).toBeLessThan(600);
      const decisions = extractDecisions([
        human("h1", "Add a cache for lookups"),
        assistant("a1", QUESTION),
        human("h2", longReply),
      ]);
      expect(decisions).toHaveLength(1);
      const [d] = decisions;
      expect(d?.signal).toBe("accept");
      expect(d?.chosen).toBe("Redis");
      expect(d?.chosen).toBe(d?.proposed);
      expect(d?.chosen?.length).toBeLessThanOrEqual(80);
      expect(d?.chosen).not.toMatch(/[\r\n]/);
    });

    it("control: the same question with a short reply does produce a decision", () => {
      const decisions = extractDecisions([
        human("h1", "Add a cache for lookups"),
        assistant("a1", QUESTION),
        human("h2", "yes"),
      ]);
      expect(decisions).toHaveLength(1);
    });
  });

  describe("each human turn is used at most once", () => {
    it("does not reuse a question for a second human reply", () => {
      const decisions = extractDecisions([
        human("h1", "Add a cache for lookups"),
        assistant("a1", QUESTION),
        human("h2", "yes"),
        human("h3", "yes"),
      ]);
      expect(decisions).toHaveLength(1);
      expect(decisions[0]?.chosen).toBe("Redis");
    });

    it("tool results do not close the question window", () => {
      const decisions = extractDecisions([
        human("h1", "Add a cache for lookups"),
        assistant("a1", QUESTION),
        toolResultTurn("r1", "t-unrelated", "ok"),
        human("h2", "yes"),
      ]);
      expect(decisions).toHaveLength(1);
    });
  });

  describe("privacy in answers", () => {
    it("redacts secrets and paths in a free-text answer", () => {
      const decisions = extractDecisions([
        human("h1", "Add a cache for lookups"),
        assistant("a1", QUESTION),
        human("h2", "in-memory, key sk-abcdef1234567890 is in /home/test/proj-alpha/.env"),
      ]);
      expect(decisions).toHaveLength(1);
      const chosen = decisions[0]?.chosen ?? "";
      expect(chosen).toContain("[key]");
      expect(chosen).toContain("[file]");
      expect(chosen).not.toContain("sk-abcdef");
      expect(chosen).not.toContain("proj-alpha");
    });
  });

  describe("determinism", () => {
    it("produces identical output, including ids, on repeated runs", () => {
      const build = (): Turn[] => [
        human("h1", "Add a cache for lookups"),
        assistant("a1", QUESTION),
        human("h2", "yes"),
        assistant("a2", "I'll add it.", [{ id: "t1", name: "Edit", input: { file_path: "/x/y/utils.ts" } }]),
        human("h3", "actually, revert that"),
      ];
      const first = extractDecisions(build());
      const second = extractDecisions(build());
      expect(first).toHaveLength(2);
      expect(second).toEqual(first);
      expect(new Set(first.map((d) => d.id)).size).toBe(first.length);
      for (const d of first) expect(d.id).toMatch(/^[0-9a-f]{40}$/);
    });

    it("produces identical output on repeated runs over fixtures", () => {
      const turns = fixtureTurns("question.jsonl");
      expect(extractDecisions(turns)).toEqual(extractDecisions(turns));
    });
  });

  describe("record invariants", () => {
    const sources: Array<[string, Turn[]]> = [
      ["question.jsonl", fixtureTurns("question.jsonl")],
      ["correction.jsonl", fixtureTurns("correction.jsonl")],
      ["simple.jsonl", fixtureTurns("simple.jsonl")],
      ["noise.jsonl", fixtureTurns("noise.jsonl")],
      [
        "synthetic-yes",
        [human("h1", "Add a cache for lookups"), assistant("a1", QUESTION), human("h2", "yes")],
      ],
      [
        "synthetic-list",
        [
          human("h1", "Add a cache"),
          assistant("a1", "Which approach should I take?\n1. Use Redis\n2. Use in-memory map"),
          human("h2", "2"),
        ],
      ],
      [
        "synthetic-revert",
        [
          human("h1", "Add a helper"),
          assistant("a1", "I'll add it.", [{ id: "t1", name: "Edit", input: { file_path: "/x/y/utils.ts" } }]),
          human("h2", "actually, revert that"),
        ],
      ],
    ];

    const all = sources.flatMap(([label, turns]) =>
      extractDecisions(turns).map((d) => ({ label, d })),
    );

    it("collects a non-trivial set of decisions to check", () => {
      expect(all.length).toBeGreaterThanOrEqual(6);
    });

    it("every decision has source history and agent claude_code", () => {
      for (const { label, d } of all) {
        expect({ label, source: d.source, agent: d.agent }).toEqual({
          label,
          source: "history",
          agent: "claude_code",
        });
      }
    });

    it("no decision carries prediction or correct", () => {
      for (const { label, d } of all) {
        expect({ label, hasPrediction: "prediction" in d, hasCorrect: "correct" in d }).toEqual({
          label,
          hasPrediction: false,
          hasCorrect: false,
        });
      }
    });

    it("free-text fields are at most 80 chars and single-line", () => {
      for (const { label, d } of all) {
        const fields: string[] = [...d.options];
        if (d.proposed !== undefined) fields.push(d.proposed);
        if (d.chosen !== undefined) fields.push(d.chosen);
        for (const f of fields) {
          expect(f.length, `${label}: ${JSON.stringify(f)}`).toBeLessThanOrEqual(80);
          expect(f, `${label}: ${JSON.stringify(f)}`).not.toMatch(/[\r\n]/);
        }
      }
    });
  });
});

// ─── (4) extractor behaviour over inline synthetic turns ──────────────

const OTHER_SESSION = "sess-synth-0002";
const Q_REDIS = "Should I use Redis or an in-memory cache?";

type ToolUse = Turn["toolUses"][number];
const edit = (id: string, file_path: string): ToolUse => ({ id, name: "Edit", input: { file_path } });
const bash = (id: string, command: string): ToolUse => ({ id, name: "Bash", input: { command } });
const inSession = (t: Turn, sessionId: string): Turn => ({ ...t, sessionId });
const sha1 = (s: string): string => createHash("sha1").update(s).digest("hex");
const freeTextOf = (d: Decision): string[] => [
  ...d.options,
  ...(d.proposed !== undefined ? [d.proposed] : []),
  ...(d.chosen !== undefined ? [d.chosen] : []),
];

function permissionTurn(
  uuid: string,
  toolUseId: string,
  permission: { decision: "accept" | "reject"; source: string },
): Turn {
  return {
    ...toolResultTurn(uuid, toolUseId, ""),
    toolResults: [{ toolUseId, isError: false, content: "", permission }],
  };
}

describe("extractDecisions / first human turn of a session", () => {
  it("yields no decision for the first human turn, even with a correction-like opener", () => {
    expect(extractDecisions([human("h1", "no, don't do that")])).toEqual([]);
    expect(
      extractDecisions([human("h1", "Fix the login redirect"), assistant("a1", "Fixed it.", [edit("t1", "/x/src/login.ts")])]),
    ).toEqual([]);
  });

  it("applies per session: each session's first human turn is skipped", () => {
    const decisions = extractDecisions([
      human("a-h1", "Fix the login redirect"),
      assistant("a-a1", "Fixed it.", [edit("t1", "/x/src/login.ts")]),
      inSession(human("b-h1", "Tidy the readme"), OTHER_SESSION),
      inSession(assistant("b-a1", "I rewrote the intro."), OTHER_SESSION),
    ]);
    expect(decisions).toEqual([]);
  });
});

describe("extractDecisions / implicit accept of the last action", () => {
  it("'go' after non-question assistant text is an accept with a said: proposal", () => {
    const decisions = extractDecisions([
      human("h1", "Tidy the readme intro"),
      assistant("a1", "I rewrote the intro section to be shorter."),
      human("h2", "go"),
    ]);
    expect(decisions).toHaveLength(1);
    const [d] = decisions;
    expect(d?.signal).toBe("accept");
    expect(d?.chosen).toBe("accept");
    expect(d?.proposed?.startsWith("said: ")).toBe(true);
    expect(d?.outcome).toEqual({ status: "kept" });
  });

  it("'go' after a tool_use proposes the tool description", () => {
    const decisions = extractDecisions([
      human("h1", "Install the date helper"),
      assistant("a1", "Installing it now.", [bash("t1", "npm install date-fns")]),
      human("h2", "go"),
    ]);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.proposed).toBe("Bash: npm install");
    expect(decisions[0]?.chosen).toBe("accept");
    expect(decisions[0]?.signal).toBe("accept");
  });
});

describe("extractDecisions / interruptions", () => {
  it("'[Request interrupted by user]' is a correction with chosen 'interrupted'", () => {
    const decisions = extractDecisions([
      human("h1", "Run the tests"),
      assistant("a1", "Running the suite.", [bash("t1", "npm test")]),
      human("h2", "[Request interrupted by user]"),
    ]);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.chosen).toBe("interrupted");
    expect(decisions[0]?.signal).toBe("correction");
    expect(decisions[0]?.proposed).toBe("Bash: npm test");
  });

  it("Esc at a permission prompt ('... for tool use') is a rejection of that action", () => {
    const decisions = extractDecisions([
      human("h1", "Run the tests"),
      assistant("a1", "Running the suite.", [bash("t1", "npm test")]),
      human("h2", "[Request interrupted by user for tool use]"),
    ]);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.chosen).toBe("reject");
    expect(decisions[0]?.signal).toBe("correction");
    expect(decisions[0]?.outcome.status).toBe("reverted");
    expect(decisions[0]?.proposed).toBe("Bash: npm test");
  });
});

describe("extractDecisions / soft corrections", () => {
  it.each([
    "can you instead use the stdlib?",
    "let's not add that dependency",
    "wait, that is the wrong file",
    "hmm, not sure that is right",
    "actually, use the other helper",
    "just do the config file",
    "use the stdlib instead",
  ])("treats %j as a correction", (reply) => {
    const decisions = extractDecisions([
      human("h1", "Add a date helper"),
      assistant("a1", "I'll add lodash for it.", [edit("t1", "/home/test/proj-alpha/src/utils.ts")]),
      human("h2", reply),
    ]);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.signal).toBe("correction");
    expect(decisions[0]?.outcome.status).toBe("reverted");
    expect(decisions[0]?.proposed).toBe("Edit: utils.ts");
  });
});

describe("extractDecisions / revert signal", () => {
  it.each(["undo that", "revert that", "please revert that edit"])("%j is signal revert", (reply) => {
    const decisions = extractDecisions([
      human("h1", "Add a helper"),
      assistant("a1", "I'll add it.", [edit("t1", "/home/test/proj-alpha/src/utils.ts")]),
      human("h2", reply),
    ]);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.signal).toBe("revert");
    expect(decisions[0]?.outcome.status).toBe("reverted");
  });
});

describe("extractDecisions / long messages are not corrections", () => {
  const LONG_START = "Don't rework the parser, but add tests for the edge cases. ";
  const LONG = LONG_START + "The new tests should cover the empty input, the redacted fields, and the permission branch in detail. ".repeat(4);

  it("a >400 char message containing \"don't\" early is accept, not correction", () => {
    expect(LONG.length).toBeGreaterThan(400);
    const decisions = extractDecisions([
      human("h1", "Add a helper"),
      assistant("a1", "I'll add it.", [edit("t1", "/home/test/proj-alpha/src/utils.ts")]),
      human("h2", LONG),
    ]);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.signal).toBe("accept");
    expect(decisions[0]?.chosen).toBe("accept");
  });

  it("control: the same opener in a short message is a correction", () => {
    const decisions = extractDecisions([
      human("h1", "Add a helper"),
      assistant("a1", "I'll add it.", [edit("t1", "/home/test/proj-alpha/src/utils.ts")]),
      human("h2", LONG_START.trim()),
    ]);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.signal).toBe("correction");
  });
});

describe("extractDecisions / pasted content and images", () => {
  it.each([
    '<pasted_content id="p-9f8e7d6c5b4a">Here is the log, token sk-abcdef1234567890</pasted_content>',
    "[Image #3] make the button blue instead of red",
  ])("%j is chosen as 'new instruction' and never echoes tag text or ids", (reply) => {
    const decisions = extractDecisions([
      human("h1", "Add a helper"),
      assistant("a1", "I'll add it.", [edit("t1", "/home/test/proj-alpha/src/utils.ts")]),
      human("h2", reply),
    ]);
    expect(decisions).toHaveLength(1);
    const [d] = decisions;
    expect(d?.chosen).toBe("new instruction");
    const serialized = JSON.stringify(d);
    expect(serialized).not.toMatch(/pasted_content|p-9f8e|Image #|\[Image|sk-abc/);
  });
});

describe("extractDecisions / user permission results", () => {
  const base = (): Turn[] => [
    human("h1", "Clean up the build output"),
    assistant("a1", "Removing the old build folder.", [bash("toolu_p1", "rm -rf dist")]),
  ];

  it("user_temporary accept becomes an accept decision with the matching tool_use as proposed", () => {
    const decisions = extractDecisions([
      ...base(),
      permissionTurn("p1", "toolu_p1", { decision: "accept", source: "user_temporary" }),
    ]);
    expect(decisions).toHaveLength(1);
    const [d] = decisions;
    expect(d?.proposed).toBe("Bash: rm -rf");
    expect(d?.chosen).toBe("accept");
    expect(d?.signal).toBe("accept");
    expect(d?.outcome).toEqual({ status: "kept" });
    expect(d?.type).toBe("destructive");
  });

  it("user_reject becomes a correction with chosen reject and reverted outcome", () => {
    const decisions = extractDecisions([
      ...base(),
      permissionTurn("p1", "toolu_p1", { decision: "reject", source: "user_reject" }),
    ]);
    expect(decisions).toHaveLength(1);
    const [d] = decisions;
    expect(d?.proposed).toBe("Bash: rm -rf");
    expect(d?.chosen).toBe("reject");
    expect(d?.signal).toBe("correction");
    expect(d?.outcome).toEqual({ status: "reverted" });
  });

  it.each(["config", "hook", "classifier"])("%s-sourced permission decisions produce no decision", (source) => {
    const decisions = extractDecisions([
      ...base(),
      permissionTurn("p1", "toolu_p1", { decision: "accept", source }),
    ]);
    expect(decisions).toEqual([]);
  });
});

describe("extractDecisions / type heuristic", () => {
  it("a filename containing destructive words does not make a Read decision destructive", () => {
    const decisions = extractDecisions([
      human("h1", "Check the screenshots"),
      assistant("a1", "Opening the screenshot.", [
        { id: "t1", name: "Read", input: { file_path: "/home/test/proj-alpha/shots/08-before-delete.png" } },
      ]),
      human("h2", "go"),
    ]);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.proposed).toBe("Read: 08-before-delete.png");
    expect(decisions[0]?.type).not.toBe("destructive");
    expect(decisions[0]?.type).toBe("ask_or_proceed");
  });

  it("a filename containing destructive words does not make an Edit decision destructive", () => {
    const decisions = extractDecisions([
      human("h1", "Document the cleanup"),
      assistant("a1", "Adding the note.", [edit("t1", "/home/test/proj-alpha/docs/08-before-delete.md")]),
      human("h2", "go"),
    ]);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.type).not.toBe("destructive");
  });

  it.each([
    ["Read", { id: "t1", name: "Read", input: { file_path: "/home/test/proj-alpha/db/migrations/0001-init.sql" } }],
    ["Grep", { id: "t1", name: "Grep", input: { pattern: "delete" } }],
    ["Glob", { id: "t1", name: "Glob", input: { pattern: "**/*remove*" } }],
  ] as Array<[string, ToolUse]>)("read-only %s targets do not drive the type", (_name, use) => {
    const decisions = extractDecisions([
      human("h1", "Look around the project"),
      assistant("a1", "Checking it.", [use]),
      human("h2", "go"),
    ]);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.type).toBe("ask_or_proceed");
  });
});

describe("extractionStats", () => {
  it("counts human turns, first-in-session turns, decisions, and signals", () => {
    const turns: Turn[] = [
      human("h1", "Add helper"),
      assistant("a1", "I'll add it.", [edit("t1", "/home/test/proj-alpha/src/utils.ts")]),
      human("h2", "undo that"),
      toolResultTurn("r1", "t-unrelated", "ok"),
      inSession(human("h3", "Tidy readme"), OTHER_SESSION),
      inSession(assistant("a2", "I rewrote it."), OTHER_SESSION),
      inSession(human("h4", "go"), OTHER_SESSION),
    ];
    expect(extractionStats(turns)).toEqual({
      humanTurns: 4,
      firstInSession: 2,
      decisions: 2,
      bySignal: { revert: 1, accept: 1 },
    });
  });
});

describe("extractDecisions / at most one decision per human turn", () => {
  const turns: Turn[] = [
    human("h1", "Add a cache for lookups"),
    assistant("a1", Q_REDIS),
    human("h2", "yes"),
    assistant("a2", "I'll add it.", [edit("t2", "/x/y/utils.ts")]),
    human("h3", "actually, revert that"),
    assistant("a3", "Done, I added the test."),
    human("h4", "go"),
    assistant("a4", "Should I also add docs?"),
    human("h5", "2"),
    human("h6", "<pasted_content id=\"p-1\">log output</pasted_content>"),
    assistant("a5", "Running it.", [bash("t5", "npm test")]),
    human("h7", "[Request interrupted by user]"),
    human("h8", "let's not do that"),
  ];

  it("each human turn is the source of at most one decision, and ids are unique", () => {
    const decisions = extractDecisions(turns);
    const humanIds = turns.filter((t) => t.isHuman).map((t) => sha1(`${t.sessionId}:${t.uuid}`));
    for (const id of humanIds) {
      expect(decisions.filter((d) => d.id === id).length).toBeLessThanOrEqual(1);
    }
    for (const d of decisions) expect(humanIds).toContain(d.id);
    expect(new Set(decisions.map((d) => d.id)).size).toBe(decisions.length);
    expect(decisions.length).toBeLessThanOrEqual(humanIds.length);
  });
});

describe("extractDecisions / id determinism", () => {
  it("each decision id is sha1 of sessionId:uuid of the human turn that produced it", () => {
    const decisions = extractDecisions([
      human("h1", "Add a helper"),
      assistant("a1", "I'll add it.", [edit("t1", "/x/y/utils.ts")]),
      human("h2", "undo that"),
    ]);
    expect(decisions.map((d) => d.id)).toEqual([sha1(`${SESSION}:h2`)]);
  });
});

describe("extractDecisions / free-text length and shape under stress", () => {
  it("every free-text field is <=80 chars and single-line for long, multi-line, and tool-driven input", () => {
    const long = "word ".repeat(120);
    const multi =
      "line one is here\nline two is here\n\nline three with /home/test/proj-alpha/src/very/deep/path/file.ts and more words to pad it out past eighty characters";
    const askTool: ToolUse = {
      id: "t9",
      name: "AskUserQuestion",
      input: { questions: [{ question: "Which?", options: [{ label: long }, { label: "short (recommended)" }] }] },
    };
    const scenarios: Turn[][] = [
      [human("h1", "Add cache"), assistant("a1", `Should I use Redis or an in-memory cache for ${long}?`), human("h2", multi)],
      [human("h1", "Add cache"), assistant("a1", `${long}. Shall I continue with this approach?`), human("h2", "no")],
      [human("h1", "Add cache"), assistant("a1", `Here is the plan:\n${long}`), human("h2", "go")],
      [human("h1", "Add cache"), assistant("a1", `Plan:\n1. ${long}\n2. ${long}`), human("h2", "2")],
      [human("h1", "Run it"), assistant("a1", "Running it.", [bash("t1", `npm run ${long}`)]), human("h2", long)],
      [human("h1", "Run it"), assistant("a1", "Doing it.", [bash("t1", "npm install")]), human("h2", "[Request interrupted by user]")],
      [human("h1", "Edit it"), assistant("a1", "Doing it.", [edit("t1", "/a/b/c.ts")]), human("h2", `actually ${multi}`)],
      [
        human("h1", "Pick one"),
        assistant("a1", "", [askTool]),
        toolResultTurn("r1", "t9", `User has answered your questions: "Which?"="${long}".`),
      ],
    ];
    let checked = 0;
    scenarios.forEach((turns, i) => {
      for (const d of extractDecisions(turns)) {
        for (const f of freeTextOf(d)) {
          checked++;
          expect(f.length, `scenario ${i}: ${JSON.stringify(f)}`).toBeLessThanOrEqual(80);
          expect(f, `scenario ${i}: ${JSON.stringify(f)}`).not.toMatch(/[\r\n]/);
        }
      }
    });
    expect(checked).toBeGreaterThan(0);
  });
});

describe("extractDecisionsBySession", () => {
  const TS_A = "2026-03-01T10:00:00.000Z";
  const TS_B = "2026-03-05T10:00:00.000Z";
  const QUESTION = "Should I use Redis or an in-memory cache?";

  /** A session with one decision: the agent asks, the user answers "ok" (accepts the proposal). */
  const answeredSession = (sid: string, ts: string): Turn[] => {
    const at = (t: Turn): Turn => ({ ...t, sessionId: sid, timestamp: ts });
    return [
      at(human(`${sid}-h1`, "Add a cache for lookups")),
      at(assistant(`${sid}-a1`, QUESTION)),
      at(human(`${sid}-h2`, "ok")),
    ];
  };
  /** A session with a single human turn: the first human turn is never a decision. */
  const emptySession = (sid: string, ts: string): Turn[] => [
    { ...human(`${sid}-h1`, "Hello there"), sessionId: sid, timestamp: ts },
  ];

  it("groups decisions per session, matching extractDecisions on each session's turns", () => {
    const a = answeredSession("sess-A", TS_A);
    const b = answeredSession("sess-B", TS_B);
    const out = extractDecisionsBySession([...a, ...b, ...emptySession("sess-E", TS_B)]);
    expect(out.map((s) => s.sessionId)).toEqual(["sess-A", "sess-B"]);
    expect(out[0]!.decisions.map((d) => d.id)).toEqual(extractDecisions(a).map((d) => d.id));
    expect(out[1]!.decisions.map((d) => d.id)).toEqual(extractDecisions(b).map((d) => d.id));
    expect(out[0]!.decisions).toHaveLength(1);
    expect(out[0]!.decisions[0]?.chosen).toBe("Redis");
  });

  it("startedAt is the timestamp of the session's first turn", () => {
    const out = extractDecisionsBySession(answeredSession("sess-A", TS_A));
    expect(out).toHaveLength(1);
    expect(out[0]!.startedAt).toBe(TS_A);
  });

  it("sorts sessions by startedAt, whatever the input order", () => {
    const a = answeredSession("sess-A", TS_A);
    const b = answeredSession("sess-B", TS_B);
    const out = extractDecisionsBySession([...b, ...a]);
    expect(out.map((s) => s.sessionId)).toEqual(["sess-A", "sess-B"]);
    expect(out.map((s) => s.startedAt)).toEqual([TS_A, TS_B]);
  });

  it("sort is stable: sessions with the same startedAt keep their input order", () => {
    const x = answeredSession("sess-X", TS_A);
    const y = answeredSession("sess-Y", TS_A);
    expect(extractDecisionsBySession([...x, ...y]).map((s) => s.sessionId)).toEqual(["sess-X", "sess-Y"]);
    expect(extractDecisionsBySession([...y, ...x]).map((s) => s.sessionId)).toEqual(["sess-Y", "sess-X"]);
  });

  it("omits sessions with no decisions", () => {
    expect(extractDecisionsBySession(emptySession("sess-E", TS_A))).toEqual([]);
    const out = extractDecisionsBySession([...emptySession("sess-E", TS_A), ...answeredSession("sess-A", TS_B)]);
    expect(out.map((s) => s.sessionId)).toEqual(["sess-A"]);
  });

  it("flattening the per-session output equals extractDecisions on the same turns", () => {
    const turns = [
      ...answeredSession("sess-A", TS_A),
      ...emptySession("sess-E", TS_A),
      ...answeredSession("sess-B", TS_B),
    ];
    const flat = extractDecisionsBySession(turns).flatMap((s) => s.decisions);
    expect(flat).toEqual(extractDecisions(turns));
  });

  it("when input order differs from time order, flattening yields the same decisions (by id)", () => {
    const turns = [...answeredSession("sess-B", TS_B), ...answeredSession("sess-A", TS_A)];
    const flat = extractDecisionsBySession(turns).flatMap((s) => s.decisions);
    const byId = (ds: Decision[]): Decision[] => [...ds].sort((p, q) => (p.id < q.id ? -1 : p.id > q.id ? 1 : 0));
    expect(byId(flat)).toEqual(byId(extractDecisions(turns)));
  });
});

// ─── extractDecisionsBySession: firstPrompt and per-decision context ──

describe("extractDecisionsBySession / firstPrompt and context", () => {
  const idOf = (uuid: string): string => createHash("sha1").update(`${SESSION}:${uuid}`).digest("hex");
  const edits = (...names: string[]): Turn["toolUses"] => names.map((n) => edit(`e-${n}`, `/x/src/${n}`));
  const askTool = (id: string): Turn["toolUses"][number] => ({
    id,
    name: "AskUserQuestion",
    input: { questions: [{ question: "Which cache?", options: [{ label: "Redis" }, { label: "In-memory" }] }] },
  });

  /**
   * Session with three decisions: an AskUserQuestion answer, an implicit accept, and another
   * implicit accept. Action 'f4' happens after the second decision's turn.
   */
  const scenario = (): Turn[] => [
    human("b-h1", "Add a cache for lookups"),
    assistant("b-a1", "Editing.", edits("f1.ts", "f2.ts")),
    assistant("b-a2", "Asking.", [askTool("ask-1")]),
    toolResultTurn("b-r1", "ask-1", '"Which cache?"="Redis"'),
    assistant("b-a3", "Testing.", [edit("e-f3", "/x/src/f3.ts"), bash("b-bash", "npm test")]),
    human("b-h2", "ok, go on"),
    assistant("b-a4", "More.", edits("f4.ts")),
    human("b-h3", "Now add tests too"),
  ];

  it("firstPrompt is the first human turn text, skipping non-human user lines", () => {
    const turns = [
      toolResultTurn("p-r0", "x0", "ok"),
      human("p-h1", "Add a cache for lookups"),
      assistant("p-a1", "Editing.", edits("f1.ts")),
      human("p-h2", "ok"),
    ];
    const [s] = extractDecisionsBySession(turns);
    expect(s?.firstPrompt).toBe("Add a cache for lookups");
  });

  it("keeps only the last 5 agent actions before the decision, oldest first", () => {
    const turns = [
      human("c-h1", "Add a cache for lookups"),
      assistant("c-a1", "Editing.", edits("f1.ts", "f2.ts", "f3.ts", "f4.ts", "f5.ts", "f6.ts", "f7.ts")),
      human("c-h2", "ok"),
    ];
    const [s] = extractDecisionsBySession(turns);
    expect(s?.decisions).toHaveLength(1);
    const id = s!.decisions[0]!.id;
    expect(s!.context[id]?.recentActions).toEqual([
      "Edit: f3.ts",
      "Edit: f4.ts",
      "Edit: f5.ts",
      "Edit: f6.ts",
      "Edit: f7.ts",
    ]);
  });

  it("excludes AskUserQuestion calls from recentActions", () => {
    const [s] = extractDecisionsBySession(scenario());
    expect(s).toBeDefined();
    for (const c of Object.values(s!.context)) {
      for (const a of c.recentActions) expect(a).not.toContain("AskUserQuestion");
    }
  });

  it("excludes actions taken after a decision's turn", () => {
    const [s] = extractDecisionsBySession(scenario());
    expect(s!.decisions).toHaveLength(3);
    const [d1, d2, d3] = s!.decisions;
    expect(s!.context[d1!.id]?.recentActions).toEqual(["Edit: f1.ts", "Edit: f2.ts"]);
    expect(s!.context[d2!.id]?.recentActions).toEqual([
      "Edit: f1.ts",
      "Edit: f2.ts",
      "Edit: f3.ts",
      "Bash: npm test",
    ]);
    expect(s!.context[d2!.id]?.recentActions).not.toContain("Edit: f4.ts");
    expect(s!.context[d3!.id]?.recentActions).toEqual([
      "Edit: f1.ts",
      "Edit: f2.ts",
      "Edit: f3.ts",
      "Bash: npm test",
      "Edit: f4.ts",
    ]);
  });

  it("stores short, redacted action descriptions with no secrets or paths", () => {
    const turns = [
      human("r-h1", "Add a cache for lookups"),
      assistant("r-a1", "Working.", [
        { id: "r1", name: "Read", input: { file_path: "/Users/x/.ssh/id_ed25519" } },
        bash("r2", "mytool sk-abcdef1234567890"),
        { id: "r3", name: "Edit", input: { file_path: "/home/test/proj/.env" } },
        bash("r4", "curl https://user:hunter2@example.com/x"),
        edit("r5", `/x/src/${"module.name.".repeat(12)}ts`),
      ]),
      human("r-h2", "ok"),
    ];
    const [s] = extractDecisionsBySession(turns);
    const acts = s!.context[s!.decisions[0]!.id]!.recentActions;
    expect(acts).toHaveLength(5);
    for (const a of acts) {
      expect(a.length).toBeLessThanOrEqual(80);
      expect(a).not.toMatch(/[/\\]/);
      expect(a).not.toContain("Users");
      expect(a).not.toContain("sk-abcdef");
      expect(a).not.toContain("hunter2");
      expect(a).not.toContain("example.com");
      expect(a).not.toContain("id_ed25519");
      expect(a).not.toContain(".env");
    }
    expect(acts).toContain("Read: [file]");
    expect(acts).toContain("Edit: [file]");
    expect(acts.some((a) => a.endsWith("…"))).toBe(true);
  });

  it("context has entries only for surviving decision ids", () => {
    const turns = [
      human("k-h1", "Add a cache for lookups"),
      assistant("k-a1", "Editing.", edits("f1.ts")),
      human("k-h2", "ok"),
      assistant("k-a2", "Trailing.", edits("f2.ts")),
    ];
    const [s] = extractDecisionsBySession(turns);
    expect(s!.decisions.map((d) => d.id)).toEqual([idOf("k-h2")]);
    expect(Object.keys(s!.context)).toEqual([idOf("k-h2")]);
    expect(s!.context[idOf("k-h1")]).toBeUndefined();
  });

  it("flattening per-session decisions still equals extractDecisions when context is attached", () => {
    const other = scenario().map((t) => inSession(t, "sess-synth-other"));
    const turns = [...scenario(), ...other];
    const out = extractDecisionsBySession(turns);
    expect(out.flatMap((s) => s.decisions)).toEqual(extractDecisions(turns));
    for (const s of out) {
      expect(Object.keys(s.context).sort()).toEqual(s.decisions.map((d) => d.id).sort());
    }
  });
});

// ─── DecisionExtra side context: agentSummary, lastToolResults, userText ──

describe("extractDecisionsBySession / DecisionExtra side context", () => {
  const ctxId = (uuid: string): string => sha1(`${SESSION}:${uuid}`);
  const askTool = (id: string): ToolUse => ({
    id,
    name: "AskUserQuestion",
    input: { questions: [{ question: "Which cache?", options: [{ label: "Redis" }, { label: "In-memory" }] }] },
  });
  const ctxOf = (turns: Turn[], uuid: string) => {
    const [s] = extractDecisionsBySession(turns);
    return s?.context[ctxId(uuid)];
  };

  describe("agentSummary", () => {
    it("is the last non-empty assistant text before the decision turn", () => {
      const turns = [
        human("s-h1", "Add a cache for lookups"),
        assistant("s-a1", "Reading the cache file first.", [edit("s-e1", "/x/src/cache.ts")]),
        toolResultTurn("s-r1", "s-e1", "ok"),
        assistant("s-a2", "Cache layer is done and the tests pass.", [edit("s-e2", "/x/src/layer.ts")]),
        human("s-h2", "ok"),
      ];
      expect(ctxOf(turns, "s-h2")?.agentSummary).toBe("Cache layer is done and the tests pass.");
    });

    it("falls back to the previous text when the final assistant turn is tool-only", () => {
      const turns = [
        human("f-h1", "Add a cache for lookups"),
        assistant("f-a1", "Cache layer is done and the tests pass.", [edit("f-e1", "/x/src/cache.ts")]),
        toolResultTurn("f-r1", "f-e1", "ok"),
        assistant("f-a2", "", [edit("f-e2", "/x/src/layer.ts")]),
        human("f-h2", "ok"),
      ];
      const [s] = extractDecisionsBySession(turns);
      expect(s?.decisions.map((d) => d.proposed)).toEqual(["Edit: layer.ts"]);
      expect(ctxOf(turns, "f-h2")?.agentSummary).toBe("Cache layer is done and the tests pass.");
    });

    it("is capped at 400 chars and collapsed to a single line", () => {
      const long = `Summary line one.\n\n${"Long paragraph of detail. ".repeat(40)}`;
      const turns = [
        human("l-h1", "Add a cache for lookups"),
        assistant("l-a1", long, [edit("l-e1", "/x/src/cache.ts")]),
        human("l-h2", "ok"),
      ];
      const s = ctxOf(turns, "l-h2")?.agentSummary ?? "";
      expect(s.length).toBeLessThanOrEqual(400);
      expect(s.length).toBeGreaterThan(300);
      expect(s.endsWith("…")).toBe(true);
      expect(s).not.toMatch(/[\r\n\t]/);
      expect(s.startsWith("Summary line one. Long paragraph")).toBe(true);
    });

    it("is redacted: no secrets, emails, paths or code", () => {
      const text = [
        "Wired the key sk-abcdef1234567890 into the client.",
        "Contact dev@example.com about it.",
        "Edited /home/test/proj-alpha/src/server.ts today.",
        "```ts\nconst secret = 1;\n```",
      ].join("\n");
      const turns = [
        human("x-h1", "Add a cache for lookups"),
        assistant("x-a1", text, [edit("x-e1", "/x/src/cache.ts")]),
        human("x-h2", "ok"),
      ];
      const s = ctxOf(turns, "x-h2")?.agentSummary ?? "";
      expect(s).not.toContain("sk-abcdef");
      expect(s).not.toContain("dev@example.com");
      expect(s).not.toContain("/home/test");
      expect(s).not.toContain("proj-alpha");
      expect(s).not.toContain("const secret");
      expect(s).toContain("[key]");
      expect(s).toContain("[email]");
      expect(s).toContain("server.ts");
      expect(s).toContain("[code]");
    });
  });

  describe("lastToolResults", () => {
    it("keeps the last 3 tool results strictly before the human turn, oldest first, with ok = !isError", () => {
      const turns = [
        human("t-h1", "Add a cache for lookups"),
        assistant("t-a1", "Editing.", [edit("t-e1", "/x/src/one.ts")]),
        toolResultTurn("t-r1", "t-e1", "RESULT-ONE"),
        assistant("t-a2", "Editing more.", [edit("t-e2", "/x/src/two.ts")]),
        toolResultTurn("t-r2", "t-e2", "RESULT-TWO", true),
        assistant("t-a3", "Running.", [bash("t-e3", "npm run build")]),
        toolResultTurn("t-r3", "t-e3", "RESULT-THREE"),
        assistant("t-a4", "Testing.", [bash("t-e4", "npm test")]),
        toolResultTurn("t-r4", "t-e4", "RESULT-FOUR"),
        human("t-h2", "ok"),
      ];
      expect(ctxOf(turns, "t-h2")?.lastToolResults).toEqual([
        { ok: false, snippet: "RESULT-TWO" },
        { ok: true, snippet: "RESULT-THREE" },
        { ok: true, snippet: "RESULT-FOUR" },
      ]);
    });

    it("does not include a turn's own tool result in that turn's decision", () => {
      const turns: Turn[] = [
        human("o-h1", "Clean up the build output"),
        assistant("o-a1", "Removing the old build folder.", [bash("toolu_o1", "rm -rf dist")]),
        {
          ...toolResultTurn("o-p1", "toolu_o1", "OWN-RESULT-TEXT"),
          toolResults: [
            {
              toolUseId: "toolu_o1",
              isError: false,
              content: "OWN-RESULT-TEXT",
              permission: { decision: "accept", source: "user_temporary" },
            },
          ],
        },
      ];
      const [s] = extractDecisionsBySession(turns);
      expect(s?.decisions.map((d) => d.id)).toEqual([ctxId("o-p1")]);
      expect(s?.context[ctxId("o-p1")]?.lastToolResults).toEqual([]);
    });

    it("does not leak an AskUserQuestion answer into its own decision, but shows it to later decisions", () => {
      const turns = [
        human("q-h1", "Add a cache for lookups"),
        assistant("q-a1", "Asking.", [askTool("q-ask")]),
        toolResultTurn("q-r1", "q-ask", '"Which cache?"="Redis"'),
        human("q-h2", "ok"),
      ];
      expect(ctxOf(turns, "q-r1")?.lastToolResults).toEqual([]);
      expect(ctxOf(turns, "q-h2")?.lastToolResults).toEqual([{ ok: true, snippet: '"Which cache?"="Redis"' }]);
    });

    it("truncates snippets to 160 chars, collapses lines, and redacts them", () => {
      const content = `error\nat /home/test/proj-alpha/.env with sk-abcdef1234567890 ${"detail ".repeat(80)}`;
      const turns = [
        human("n-h1", "Add a cache for lookups"),
        assistant("n-a1", "Running.", [bash("n-e1", "npm test")]),
        toolResultTurn("n-r1", "n-e1", content),
        human("n-h2", "ok"),
      ];
      const [r] = ctxOf(turns, "n-h2")?.lastToolResults ?? [];
      expect(r).toBeDefined();
      expect(r!.ok).toBe(true);
      expect(r!.snippet.length).toBeLessThanOrEqual(160);
      expect(r!.snippet.endsWith("…")).toBe(true);
      expect(r!.snippet).not.toMatch(/[\r\n\t]/);
      expect(r!.snippet).not.toContain("sk-abcdef");
      expect(r!.snippet).not.toContain("proj-alpha");
      expect(r!.snippet).not.toContain("/home");
      expect(r!.snippet).toContain("[file]");
      expect(r!.snippet).toContain("[key]");
    });
  });

  describe("userText", () => {
    it("is the redacted human text, capped at 200 chars", () => {
      const text = `Keep going, and mail dev@example.com about the cache layer. ${"More detail follows here. ".repeat(20)}`;
      const turns = [
        human("u-h1", "Add a cache for lookups"),
        assistant("u-a1", "Editing.", [edit("u-e1", "/x/src/cache.ts")]),
        human("u-h2", text),
      ];
      const u = ctxOf(turns, "u-h2")?.userText ?? "";
      expect(u.length).toBeLessThanOrEqual(200);
      expect(u.length).toBeGreaterThan(150);
      expect(u.endsWith("…")).toBe(true);
      expect(u).toContain("[email]");
      expect(u).not.toContain("dev@example.com");
    });

    it("is the chosen answer for AskUserQuestion decisions", () => {
      const turns = [
        human("q2-h1", "Add a cache for lookups"),
        assistant("q2-a1", "Asking.", [askTool("q2-ask")]),
        toolResultTurn("q2-r1", "q2-ask", '"Which cache?"="Redis"'),
      ];
      expect(ctxOf(turns, "q2-r1")?.userText).toBe("Redis");
    });

    it("is 'accept' or 'reject' for permission-sourced decisions", () => {
      const accepted = [
        human("p-h1", "Clean up the build output"),
        assistant("p-a1", "Removing the old build folder.", [bash("toolu_p1", "rm -rf dist")]),
        permissionTurn("p-p1", "toolu_p1", { decision: "accept", source: "user_temporary" }),
      ];
      const rejected = [
        human("r-h1", "Clean up the build output"),
        assistant("r-a1", "Removing the old build folder.", [bash("toolu_r1", "rm -rf dist")]),
        permissionTurn("r-p1", "toolu_r1", { decision: "reject", source: "user_reject" }),
      ];
      expect(ctxOf(accepted, "p-p1")?.userText).toBe("accept");
      expect(ctxOf(rejected, "r-p1")?.userText).toBe("reject");
    });

    it("is the interrupt text for interrupted decisions", () => {
      const turns = [
        human("i-h1", "Run the tests"),
        assistant("i-a1", "Running the suite.", [bash("i-t1", "npm test")]),
        human("i-h2", "[Request interrupted by user for tool use]"),
      ];
      expect(ctxOf(turns, "i-h2")?.userText).toBe("[Request interrupted by user for tool use]");
    });

    it("is the redacted human text for text answers to a question", () => {
      const answer = "The simpler approach wins because we do not need persistence across restarts for this tool";
      const turns = [
        human("a-h1", "Add a cache for lookups"),
        assistant("a-a1", Q_REDIS, []),
        human("a-h2", answer),
      ];
      expect(ctxOf(turns, "a-h2")?.userText).toBe(answer);
    });
  });

  describe("Decision records are unchanged by side context", () => {
    const longAnswer =
      "The simpler approach wins because we do not need persistence across restarts for this internal tool that runs only on a laptop during development work today";
    const mixed = (): Turn[] => [
      human("m-h1", "Add a cache for lookups"),
      assistant("m-a1", Q_REDIS, []),
      human("m-h2", longAnswer),
      assistant("m-a2", "Editing the layer.", [edit("m-e2", "/x/src/layer.ts")]),
      toolResultTurn("m-r2", "m-e2", "ok"),
      assistant("m-a3", "Running the suite.", [bash("m-e3", "npm test")]),
      human("m-h3", "[Request interrupted by user for tool use]"),
      assistant("m-a4", "Asking.", [askTool("m-ask")]),
      toolResultTurn("m-r4", "m-ask", '"Which cache?"="In-memory"'),
      assistant("m-a5", "Removing the folder.", [bash("m-p5", "rm -rf dist")]),
      permissionTurn("m-p6", "m-p5", { decision: "reject", source: "user_reject" }),
      human("m-h7", "Looks good, ship it"),
    ];

    it("free-text fields stay <=80 chars while userText keeps up to 200", () => {
      expect(longAnswer.length).toBeGreaterThan(80);
      expect(longAnswer.length).toBeLessThanOrEqual(200);
      const [s] = extractDecisionsBySession([
        human("L-h1", "Add a cache for lookups"),
        assistant("L-a1", Q_REDIS, []),
        human("L-h2", longAnswer),
      ]);
      const d = s?.decisions.find((x) => x.id === ctxId("L-h2"));
      expect(d).toBeDefined();
      for (const t of freeTextOf(d!)) expect(t.length).toBeLessThanOrEqual(80);
      expect(d!.chosen).not.toBe(longAnswer);
      expect(s!.context[d!.id]?.userText).toBe(longAnswer);
    });

    it("extractDecisions output is identical with and without a contextOut map", () => {
      const turns = mixed();
      expect(extractDecisions(turns, { contextOut: new Map() })).toEqual(extractDecisions(turns));
    });

    it("every decision has exactly one context entry with the four DecisionExtra keys", () => {
      const turns = mixed();
      const flat = extractDecisionsBySession(turns).flatMap((s) => s.decisions);
      expect(flat.length).toBeGreaterThan(0);
      for (const s of extractDecisionsBySession(turns)) {
        expect(Object.keys(s.context).sort()).toEqual(s.decisions.map((d) => d.id).sort());
        for (const c of Object.values(s.context)) {
          expect(Object.keys(c).sort()).toEqual(["agentSummary", "lastToolResults", "recentActions", "userText"]);
        }
      }
      expect(extractDecisionsBySession(turns).flatMap((s) => s.decisions)).toEqual(extractDecisions(turns));
    });
  });
});

// ─── (5) type is derived from agent-side text only ────────────────────

describe("extractDecisions / type depends only on agent-side text", () => {
  const decisionIdOf = (uuid: string): string => sha1(`${SESSION}:${uuid}`);
  const typeAt = (turns: Turn[], uuid: string): Decision["type"] | undefined =>
    extractDecisions(turns).find((d) => d.id === decisionIdOf(uuid))?.type;
  const askToolUse = (id: string): ToolUse => ({
    id,
    name: "AskUserQuestion",
    input: { questions: [{ question: "Which cache?", options: [{ label: "Redis" }, { label: "In-memory" }] }] },
  });

  interface DecisionPath {
    name: string;
    /** Two human replies that differ only in words that would trigger other types. */
    replies: [string, string];
    /** uuids of turns whose decision type must match across the two replies. */
    targets: string[];
    build: (reply: string) => Turn[];
  }

  const DESTRUCTIVE_WORDS = "delete everything with rm -rf and force push";
  const LIBRARY_WORDS = "install the redis library";

  const paths: DecisionPath[] = [
    {
      name: "AskUserQuestion answer",
      replies: [DESTRUCTIVE_WORDS, "ok go"],
      targets: ["ask-r1"],
      build: (reply) => [
        human("ask-h1", "Pick a cache for the lookups"),
        assistant("ask-a1", "Asking which cache to use.", [askToolUse("ask-q1")]),
        toolResultTurn("ask-r1", "ask-q1", `"Which cache?"="${reply}"`),
      ],
    },
    {
      name: "text-question answer",
      replies: [DESTRUCTIVE_WORDS, "ok go"],
      targets: ["tq-h2"],
      build: (reply) => [
        human("tq-h1", "Add a cache for lookups"),
        assistant("tq-a1", Q_REDIS),
        human("tq-h2", reply),
      ],
    },
    {
      name: "correction after tool action",
      replies: [`No, don't do that. ${DESTRUCTIVE_WORDS}`, "No, don't do that. Sounds good"],
      targets: ["cr-h2"],
      build: (reply) => [
        human("cr-h1", "Tidy the test setup"),
        assistant("cr-a1", "Running the suite.", [bash("cr-t1", "npm test")]),
        human("cr-h2", reply),
      ],
    },
    {
      name: "soft correction",
      replies: [`Sure, but instead of that, ${DESTRUCTIVE_WORDS}`, `Sure, but instead of that, ${LIBRARY_WORDS}`],
      targets: ["sc-h2"],
      build: (reply) => [
        human("sc-h1", "Refactor the layer"),
        assistant("sc-a1", "Editing the layer.", [edit("sc-t1", "/x/src/layer.ts")]),
        human("sc-h2", reply),
      ],
    },
    {
      name: "interrupt",
      replies: [`[Request interrupted by user for tool use] ${DESTRUCTIVE_WORDS}`, "[Request interrupted by user for tool use] ok go"],
      targets: ["in-h2"],
      build: (reply) => [
        human("in-h1", "Run the tests"),
        assistant("in-a1", "Running the suite.", [bash("in-t1", "npm test")]),
        human("in-h2", reply),
      ],
    },
    {
      name: "move-on accept",
      replies: [LIBRARY_WORDS, "sure"],
      targets: ["mo-h2"],
      build: (reply) => [
        human("mo-h1", "Clean up the build output"),
        assistant("mo-a1", "Removing the old build folder.", [bash("mo-t1", "rm -rf dist")]),
        human("mo-h2", reply),
      ],
    },
    {
      // The permission result carries no user words; the reply is a trailing human turn,
      // so both the permission decision and the trailing move-on decision are checked.
      name: "user permission",
      replies: [`${LIBRARY_WORDS}, then ${DESTRUCTIVE_WORDS}`, "ok go"],
      targets: ["pm-p1", "pm-h2"],
      build: (reply) => [
        human("pm-h1", "Clean up the build output"),
        assistant("pm-a1", "Removing the old build folder.", [bash("pm-t1", "rm -rf dist")]),
        permissionTurn("pm-p1", "pm-t1", { decision: "accept", source: "user_temporary" }),
        human("pm-h2", reply),
      ],
    },
  ];

  for (const path of paths) {
    it(`${path.name}: decision type is identical for both human replies`, () => {
      const first = path.build(path.replies[0]);
      const second = path.build(path.replies[1]);
      for (const uuid of path.targets) {
        const a = typeAt(first, uuid);
        expect(a, `no decision for ${uuid}`).toBeDefined();
        expect(typeAt(second, uuid)).toBe(a);
      }
    });
  }

  describe("positive control: agent-side keywords still drive type", () => {
    it("agent question 'Should I delete the old migration files?' yields destructive", () => {
      const turns = [
        human("pc-h1", "Clean up the old schema"),
        assistant("pc-a1", "Should I delete the old migration files?"),
        human("pc-h2", "ok go"),
      ];
      expect(typeAt(turns, "pc-h2")).toBe("destructive");
    });

    it("agent action 'npm install lodash' yields library_choice", () => {
      const turns = [
        human("pa-h1", "Set up the parser"),
        assistant("pa-a1", "Installing it.", [bash("pa-t1", "npm install lodash")]),
        human("pa-h2", "ok go"),
      ];
      const d = extractDecisions(turns).find((x) => x.id === decisionIdOf("pa-h2"));
      expect(d?.proposed).toBe("Bash: npm install");
      expect(d?.type).toBe("library_choice");
    });
  });
});

// ─── includeFull: raw per-decision context (offline ceiling test only) ───────

describe("extractDecisionsBySession / includeFull (ceiling test only)", () => {
  const fullOf = (turns: Turn[], uuid: string) => {
    const [s] = extractDecisionsBySession(turns, { includeFull: true });
    const id = sha1(`${SESSION}:${uuid}`);
    return { s, id, f: s?.full?.[id] };
  };

  describe("without includeFull", () => {
    it("has no `full` field on any session", () => {
      const turns = [
        human("n-h1", "Add a cache for lookups"),
        assistant("n-a1", "Cache layer is done.", [edit("n-e1", "/x/src/cache.ts")]),
        human("n-h2", "ok"),
      ];
      const sessions = extractDecisionsBySession(turns);
      expect(sessions.length).toBeGreaterThan(0);
      for (const s of sessions) {
        expect(s).not.toHaveProperty("full");
        expect(Object.keys(s)).not.toContain("full");
      }
    });

    it("retains no raw text beyond the redacted caps (summary 400, tool snippet 160)", () => {
      const turns = [
        human("n-h1", "Add a cache for lookups"),
        assistant("n-a1", `${"s ".repeat(300)}SUMTAIL-n done.`, [edit("n-e1", "/x/src/cache.ts")]),
        toolResultTurn("n-r1", "n-e1", `${"t ".repeat(200)}TOOLTAIL-n`),
        human("n-h2", "ok"),
      ];
      const sessions = extractDecisionsBySession(turns);
      // firstPrompt is the pre-existing in-memory field and is excluded from this check.
      const { firstPrompt: _omit, ...rest } = sessions[0]!;
      const serialized = JSON.stringify(rest);
      expect(serialized).not.toContain("SUMTAIL-n");
      expect(serialized).not.toContain("TOOLTAIL-n");
    });

    it("produces the same decisions and context as the full variant", () => {
      const turns = [
        human("n-h1", "Add a cache for lookups"),
        assistant("n-a1", "Cache layer is done.", [edit("n-e1", "/x/src/cache.ts")]),
        toolResultTurn("n-r1", "n-e1", "ok"),
        human("n-h2", "ok"),
      ];
      const plain = extractDecisionsBySession(turns);
      const full = extractDecisionsBySession(turns, { includeFull: true });
      expect(plain.map((s) => s.decisions)).toEqual(full.map((s) => s.decisions));
      expect(plain.map((s) => s.context)).toEqual(full.map((s) => s.context));
    });
  });

  describe("with includeFull", () => {
    it("agentSummaryFull is the raw last assistant text, whitespace-collapsed, capped at 4000", () => {
      const text = `Line one. Edited /Users/alex/work/app/src/cache.ts, mailed dev@example.test.\n\n${"w ".repeat(750)}MIDFULL-n ${"w ".repeat(2500)}FULLTAIL-n`;
      const turns = [
        human("f-h1", "Add a cache for lookups"),
        assistant("f-a1", text, [edit("f-e1", "/x/src/cache.ts")]),
        human("f-h2", "ok"),
      ];
      const { f } = fullOf(turns, "f-h2");
      expect(f).toBeDefined();
      const s = f!.agentSummaryFull;
      expect(s.length).toBeLessThanOrEqual(4000);
      expect(s).not.toMatch(/[\r\n\t]/);
      expect(s.startsWith("Line one. Edited /Users/alex/work/app/src/cache.ts, mailed dev@example.test.")).toBe(true);
      expect(s).toContain("MIDFULL-n"); // inside the 4000 cap
      expect(s).not.toContain("FULLTAIL-n"); // beyond the cap
    });

    it("toolResultsFull keeps the last 3 results before the turn, oldest first, with ok = !isError", () => {
      const turns = [
        human("f-h1", "Add a cache for lookups"),
        assistant("f-a1", "Editing one.", [edit("f-e1", "/x/src/one.ts")]),
        toolResultTurn("f-r1", "f-e1", "R1-old"),
        assistant("f-a2", "Editing two.", [edit("f-e2", "/x/src/two.ts")]),
        toolResultTurn("f-r2", "f-e2", `R2-err ${"x ".repeat(1500)}`, true),
        assistant("f-a3", "Running.", [bash("f-e3", "npm run build")]),
        toolResultTurn("f-r3", "f-e3", "R3-ok"),
        assistant("f-a4", "Testing.", [bash("f-e4", "npm test")]),
        toolResultTurn("f-r4", "f-e4", "R4-ok"),
        human("f-h2", "ok"),
      ];
      const { f } = fullOf(turns, "f-h2");
      expect(f).toBeDefined();
      expect(f!.toolResultsFull).toHaveLength(3);
      expect(f!.toolResultsFull.map((r) => r.ok)).toEqual([false, true, true]);
      expect(f!.toolResultsFull[0]!.text.startsWith("R2-err")).toBe(true);
      expect(f!.toolResultsFull[0]!.text.length).toBe(2000);
      expect(f!.toolResultsFull.map((r) => r.text.slice(0, 6))).toEqual(["R2-err", "R3-ok", "R4-ok"]);
    });

    it("goalFull is the first human prompt, whitespace-collapsed, capped at 1500", () => {
      const turns = [
        human("g-h1", `Please    fix\n\nthe   bug ${"p ".repeat(1000)}GOALTAIL-g`),
        assistant("g-a1", "Fixing.", [edit("g-e1", "/x/src/bug.ts")]),
        human("g-h2", "ok"),
      ];
      const { f } = fullOf(turns, "g-h2");
      expect(f?.goalFull).toBeDefined();
      expect(f!.goalFull!.length).toBeLessThanOrEqual(1500);
      expect(f!.goalFull!.startsWith("Please fix the bug")).toBe(true);
      expect(f!.goalFull).not.toContain("GOALTAIL-g");
    });

    it("keeps emails and paths verbatim (raw, not redacted)", () => {
      const turns = [
        human("v-h1", "Fix the cache for dev@example.test in /Users/alex/work/app/src/cache.ts"),
        assistant("v-a1", "Done.", [edit("v-e1", "/x/src/cache.ts")]),
        human("v-h2", "ok"),
      ];
      const { f } = fullOf(turns, "v-h2");
      expect(f!.goalFull).toContain("dev@example.test");
      expect(f!.goalFull).toContain("/Users/alex/work/app/src/cache.ts");
      expect(f!.agentSummaryFull).toBe("Done.");
    });

    it("has an entry for exactly the decision ids, and does not alter decisions or context", () => {
      const turns = [
        human("k-h1", "Add a cache"),
        assistant("k-a1", "Editing.", [edit("k-e1", "/x/src/cache.ts")]),
        human("k-h2", "ok"),
        assistant("k-a2", "Running.", [bash("k-e2", "npm test")]),
        human("k-h3", "no"),
      ];
      const [s] = extractDecisionsBySession(turns, { includeFull: true });
      expect(Object.keys(s!.full!).sort()).toEqual(s!.decisions.map((d) => d.id).sort());
      const [plain] = extractDecisionsBySession(turns);
      expect(s!.decisions).toEqual(plain!.decisions);
      expect(s!.context).toEqual(plain!.context);
    });

    it("flattening per-session decisions still equals extractDecisions", () => {
      const turns = [
        human("q-h1", "Add a cache"),
        assistant("q-a1", "Editing.", [edit("q-e1", "/x/src/cache.ts")]),
        toolResultTurn("q-r1", "q-e1", "ok"),
        human("q-h2", "ok"),
        assistant("q-a2", "Running.", [bash("q-e2", "npm test")]),
        toolResultTurn("q-r2", "q-e2", "fail", true),
        human("q-h3", "no"),
      ];
      const flat = extractDecisionsBySession(turns, { includeFull: true }).flatMap((s) => s.decisions);
      expect(flat).toEqual(extractDecisions(turns));
      expect(flat).toEqual(extractDecisionsBySession(turns).flatMap((s) => s.decisions));
    });
  });
});
