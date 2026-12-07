import { describe, it, expect, vi } from "vitest";
import { DoneCheckDetector, maskSecrets, selectActiveRules, type DoneCheckInput } from "../src/engine/doneCheck.js";
import { LOCAL_MODEL, type LlmClient } from "../src/engine/llm.js";
import type { Rule } from "../src/shared/schema.js";

type CompleteArgs = Parameters<LlmClient["complete"]>[0];

/** Fake LLM. A string reply resolves with that text; a function overrides the whole behavior. */
function fakeLlm(reply: string | ((args: CompleteArgs) => Promise<string>) = "{}") {
  const impl = typeof reply === "string" ? async (_args: CompleteArgs) => reply : reply;
  const complete = vi.fn(impl);
  const llm = { complete } as unknown as LlmClient;
  return { llm, complete };
}

const OK = (p: number, extra: Record<string, unknown> = {}) => JSON.stringify({ p_object: p, ruleIds: [], ...extra });

function input(over: Partial<DoneCheckInput> = {}): DoneCheckInput {
  return {
    goal: "Add a cache layer",
    redirections: [],
    agentSummary: "Cache layer is done.",
    toolResults: [],
    context: { repo: "acme/api", stack: ["node", "ts"], phase: "production" },
    ...over,
  };
}

function rule(over: Partial<Rule> & { id: string }): Rule {
  return {
    text: "rule text",
    decisionType: "library_choice",
    scope: { kind: "global" },
    timesSeen: 1,
    strength: "strong",
    lastSeen: "2026-01-01T00:00:00.000Z",
    sourceDecisionIds: [],
    confirmedByUser: true,
    active: true,
    ...over,
  };
}

async function scoreWith(reply: string, over: Partial<DoneCheckInput> = {}, rules: Rule[] = []) {
  const { llm } = fakeLlm(reply);
  return new DoneCheckDetector(llm).score(input(over), { rules });
}

async function promptFor(over: Partial<DoneCheckInput> = {}, rules: Rule[] = []): Promise<string> {
  const { llm, complete } = fakeLlm(OK(0.2));
  await new DoneCheckDetector(llm).score(input(over), { rules });
  expect(complete).toHaveBeenCalledTimes(1);
  return complete.mock.calls[0]![0].user;
}

/** Value of the first prompt line that starts with `prefix`, with the prefix removed. */
function valueOf(p: string, prefix: string): string {
  const line = p.split("\n").find((l) => l.startsWith(prefix));
  if (line === undefined) throw new Error(`no prompt line starting with ${JSON.stringify(prefix)}`);
  return line.slice(prefix.length);
}

describe("DoneCheckDetector: parsing", () => {
  it("parses p_object, objection and ruleIds", async () => {
    const rules = [rule({ id: "rule-a" }), rule({ id: "rule-b" })];
    const s = await scoreWith(
      JSON.stringify({ p_object: 0.42, objection: "Tests were never run.", ruleIds: ["rule-a"] }),
      {},
      rules,
    );
    expect(s.pObject).toBe(0.42);
    expect(s.objection).toBe("Tests were never run.");
    expect(s.ruleIds).toEqual(["rule-a"]);
  });

  it("omits objection when it is absent or blank", async () => {
    const absent = await scoreWith(JSON.stringify({ p_object: 0.3 }));
    expect(absent).not.toHaveProperty("objection");
    const blank = await scoreWith(JSON.stringify({ p_object: 0.3, objection: "   " }));
    expect(blank).not.toHaveProperty("objection");
  });

  it.each([
    ["above 1", 1.7, 1],
    ["below 0", -0.3, 0],
    ["exactly 0", 0, 0],
    ["exactly 1", 1, 1],
    ["mid-range", 0.55, 0.55],
  ])("clamps p_object %s", async (_label, raw, expected) => {
    const s = await scoreWith(OK(raw));
    expect(s.pObject).toBe(expected);
  });

  it("accepts a numeric string for p_object", async () => {
    expect((await scoreWith(OK("0.6" as unknown as number))).pObject).toBe(0.6);
    expect((await scoreWith(OK(" 0.25 " as unknown as number))).pObject).toBe(0.25);
  });

  it("treats a blank string p_object as unparsable and falls back to baseRate", async () => {
    const s = await scoreWith(OK("   " as unknown as number), { baseRate: 0.3 });
    expect(s.pObject).toBe(0.3);
    expect(s.ruleIds).toEqual([]);
  });

  it("treats a blank string p_object as unparsable and falls back to 0.1 without baseRate", async () => {
    const s = await scoreWith(OK("" as unknown as number));
    expect(s.pObject).toBe(0.1);
  });

  it("parses JSON wrapped in a code fence", async () => {
    const s = await scoreWith('```json\n{"p_object": 0.7, "ruleIds": []}\n```');
    expect(s.pObject).toBe(0.7);
  });

  it("filters ruleIds to the supplied rules and keeps the response order", async () => {
    const rules = [rule({ id: "rule-a" }), rule({ id: "rule-b" })];
    const s = await scoreWith(
      JSON.stringify({ p_object: 0.5, ruleIds: ["rule-b", "ghost", "rule-a", 7] }),
      {},
      rules,
    );
    expect(s.ruleIds).toEqual(["rule-b", "rule-a"]);
  });

  it("redacts and single-lines the objection, capped at 160 chars", async () => {
    const s = await scoreWith(
      JSON.stringify({
        p_object: 0.5,
        objection: `Line one\nmail dev@example.com about it. ${"word ".repeat(60)}`,
      }),
    );
    expect(s.objection).toBeDefined();
    expect(s.objection!.length).toBeLessThanOrEqual(160);
    expect(s.objection!.endsWith("…")).toBe(true);
    expect(s.objection).not.toMatch(/[\r\n\t]/);
    expect(s.objection).not.toContain("dev@example.com");
    expect(s.objection).toContain("[email]");
  });
});

describe("DoneCheckDetector: fallback on unparsable output", () => {
  it.each([
    ["an in-range baseRate", 0.37, 0.37],
    ["a baseRate above 1 (clamped)", 1.8, 1],
    ["a baseRate below 0 (clamped)", -0.4, 0],
  ])("uses %s", async (_label, baseRate, expected) => {
    const s = await scoreWith("this is not json", { baseRate });
    expect(s.pObject).toBe(expected);
    expect(s.ruleIds).toEqual([]);
    expect(s).not.toHaveProperty("objection");
  });

  it("uses 0.1 when there is no baseRate", async () => {
    const s = await scoreWith("this is not json");
    expect(s.pObject).toBe(0.1);
  });

  it("falls back for a JSON object without p_object, and for a top-level array", async () => {
    expect((await scoreWith("{}")).pObject).toBe(0.1);
    expect((await scoreWith("[0.5]")).pObject).toBe(0.1);
    expect((await scoreWith('{"p_object": "high"}')).pObject).toBe(0.1);
  });

  it("falls back when the LLM call throws and rethrow is off", async () => {
    const { llm } = fakeLlm(async () => {
      throw new Error("upstream 500");
    });
    const s = await new DoneCheckDetector(llm).score(input({ baseRate: 0.2 }), { rules: [] });
    expect(s.pObject).toBe(0.2);
  });
});

describe("DoneCheckDetector: rethrow semantics", () => {
  it("rethrows LLM errors when rethrow is enabled", async () => {
    const { llm } = fakeLlm(async () => {
      throw new Error("upstream 500");
    });
    await expect(new DoneCheckDetector(llm, { rethrow: true }).score(input(), { rules: [] })).rejects.toThrow(
      "upstream 500",
    );
  });

  it("throws on unparsable output when rethrow is enabled", async () => {
    const { llm } = fakeLlm("this is not json");
    await expect(new DoneCheckDetector(llm, { rethrow: true }).score(input(), { rules: [] })).rejects.toThrow(
      "done check: unparsable model response",
    );
  });

  it("throws when p_object is missing and rethrow is enabled", async () => {
    const { llm } = fakeLlm("{}");
    await expect(new DoneCheckDetector(llm, { rethrow: true }).score(input(), { rules: [] })).rejects.toThrow(
      "done check: unparsable model response",
    );
  });

  it("returns a normal score on good output when rethrow is enabled", async () => {
    const { llm } = fakeLlm(OK(0.4));
    const s = await new DoneCheckDetector(llm, { rethrow: true }).score(input(), { rules: [] });
    expect(s.pObject).toBe(0.4);
  });
});

describe("DoneCheckDetector: prompt contents", () => {
  it("sends the system prompt and the Sonnet model", async () => {
    const { llm, complete } = fakeLlm(OK(0.2));
    await new DoneCheckDetector(llm).score(input(), { rules: [] });
    const args = complete.mock.calls[0]![0];
    expect(args.model).toBe(LOCAL_MODEL);
    expect(args.system).toContain("OBJECT");
    expect(args.maxTokens).toBe(500);
  });

  it("includes the goal and the agent's final summary", async () => {
    const p = await promptFor({ goal: "Migrate billing to v2", agentSummary: "Billing migration is complete." });
    expect(p).toContain("Session goal: Migrate billing to v2");
    expect(p).toContain("Agent's final summary / done claim: Billing migration is complete.");
  });

  it("includes repo, stack and phase", async () => {
    const p = await promptFor();
    expect(p).toContain("Repo: acme/api; stack: node, ts; phase: production");
    const bare = await promptFor({ context: { stack: [], phase: "unknown" } });
    expect(bare).toContain("Repo: unknown; stack: unknown; phase: unknown");
  });

  it("includes at most the last 3 redirections", async () => {
    const p = await promptFor({
      redirections: ["ZERO-REDIR", "ONE-REDIR", "TWO-REDIR", "THREE-REDIR", "FOUR-REDIR"],
    });
    expect(p).toContain("Redirections the user already gave this session:");
    expect(p).not.toContain("ZERO-REDIR");
    expect(p).not.toContain("ONE-REDIR");
    expect(p).toContain("- TWO-REDIR");
    expect(p).toContain("- THREE-REDIR");
    expect(p).toContain("- FOUR-REDIR");
  });

  it("marks the last 3 tool results OK or ERROR, oldest first", async () => {
    const p = await promptFor({
      toolResults: [
        { ok: true, snippet: "R-OLD" },
        { ok: true, snippet: "R-A" },
        { ok: false, snippet: "R-B" },
        { ok: true, snippet: "R-C" },
      ],
    });
    expect(p).toContain("Last tool results (oldest first):");
    expect(p).not.toContain("R-OLD");
    expect(p).toContain("- OK: R-A");
    expect(p).toContain("- ERROR: R-B");
    expect(p).toContain("- OK: R-C");
    expect(p.indexOf("R-A")).toBeLessThan(p.indexOf("R-B"));
    expect(p.indexOf("R-B")).toBeLessThan(p.indexOf("R-C"));
  });

  it("includes at most 8 rules as id, strength and text only", async () => {
    const rules = Array.from({ length: 10 }, (_, i) =>
      rule({
        id: `rule-${String(i).padStart(2, "0")}`,
        text: `Rule body ${String(i).padStart(2, "0")}`,
        strength: "weak",
        timesSeen: 42,
        scope: { kind: "repo", repo: "scoped-repo-name" },
        conditions: ["cond-marker-ZZZ"],
        sourceDecisionIds: ["dec-SRC-777"],
        lastSeen: "2025-05-05T00:00:00.000Z",
      }),
    );
    const p = await promptFor({}, rules);
    expect(p).toContain("User rules:");
    for (let i = 0; i < 8; i++) {
      expect(p).toContain(`- [rule-${String(i).padStart(2, "0")}] (weak) Rule body ${String(i).padStart(2, "0")}`);
    }
    expect(p).not.toContain("rule-08");
    expect(p).not.toContain("rule-09");
    expect(p).not.toContain("scoped-repo-name");
    expect(p).not.toContain("cond-marker-ZZZ");
    expect(p).not.toContain("dec-SRC-777");
    expect(p).not.toContain("timesSeen");
    expect(p).not.toMatch(/2025-05-05/);
  });

  it("caps each rule text at 120 chars", async () => {
    const p = await promptFor({}, [rule({ id: "rule-long", text: "alpha ".repeat(60) })]);
    const value = valueOf(p, "- [rule-long] (strong) ");
    expect(value.length).toBeLessThanOrEqual(120);
    expect(value.endsWith("…")).toBe(true);
  });

  it("includes the base-rate sentence only when baseRate is given", async () => {
    const withRate = await promptFor({ baseRate: 0.37 });
    expect(withRate).toContain("Historically about 37% of this user's completions draw an objection to the result");
    const without = await promptFor();
    expect(without).not.toContain("Historically");
  });

  it("clamps the base-rate percentage to 0..100", async () => {
    const p = await promptFor({ baseRate: 1.5 });
    expect(p).toContain("Historically about 100%");
  });

  it("caps long fields to their limits", async () => {
    const p = await promptFor(
      {
        goal: "goal ".repeat(100),
        redirections: ["redir ".repeat(60)],
        agentSummary: "summary ".repeat(100),
        toolResults: [{ ok: true, snippet: "snip ".repeat(100) }],
      },
      [rule({ id: "rule-cap", text: "rule ".repeat(100) })],
    );
    expect(valueOf(p, "Session goal: ").length).toBeLessThanOrEqual(200);
    expect(valueOf(p, "Agent's final summary / done claim: ").length).toBeLessThanOrEqual(400);
    const redirLine = p.split("\n").find((l) => l.startsWith("- redir"));
    expect(redirLine).toBeDefined();
    expect(redirLine!.slice(2).length).toBeLessThanOrEqual(80);
    expect(valueOf(p, "- OK: ").length).toBeLessThanOrEqual(160);
    expect(valueOf(p, "- [rule-cap] (strong) ").length).toBeLessThanOrEqual(120);
  });

  it("redacts secrets and emails in every free-text field", async () => {
    const p = await promptFor(
      {
        goal: "Deploy with sk-live0123456789ABCDEF for dev@example.com",
        redirections: ["Use key sk-live0123456789ABCDEF for ops@example.com"],
        agentSummary: "Pushed using sk-live0123456789ABCDEF, mail ops@example.com, file /home/test/proj-alpha/.env",
        toolResults: [{ ok: false, snippet: "auth failed for dev@example.com with sk-live0123456789ABCDEF" }],
      },
      [rule({ id: "rule-x", text: "Never send mail to ops@example.com or use sk-live0123456789ABCDEF" })],
    );
    expect(p).not.toContain("sk-live0123456789ABCDEF");
    expect(p).not.toContain("dev@example.com");
    expect(p).not.toContain("ops@example.com");
    expect(p).not.toContain("/home/test");
    expect(p).toContain("[key]");
    expect(p).toContain("[email]");
  });

  it("redacts secrets and emails in the repo and stack context fields", async () => {
    const p = await promptFor({
      context: { repo: "ops@example.com", stack: ["sk-live0123456789ABCDEF"], phase: "production" },
    });
    expect(p).not.toContain("ops@example.com");
    expect(p).not.toContain("sk-live0123456789ABCDEF");
  });

  it("contains no timestamps, rule metadata or source decision ids", async () => {
    const p = await promptFor({ goal: "Add a cache layer" }, [
      rule({
        id: "rule-m",
        lastSeen: "2025-05-05T00:00:00.000Z",
        sourceDecisionIds: ["dec-SRC-777"],
        timesSeen: 42,
        conditions: ["cond-marker-ZZZ"],
      }),
    ]);
    expect(p).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(p).not.toMatch(/\d{2}:\d{2}:\d{2}/);
    expect(p).not.toContain("dec-SRC-777");
    expect(p).not.toContain("cond-marker-ZZZ");
    expect(p).not.toContain("timesSeen");
    expect(p).not.toContain("sourceDecisionIds");
  });
});

describe("selectActiveRules", () => {
  const ids = (rules: Rule[]): string[] => rules.map((r) => r.id);

  it("keeps only active rules, whatever their timesSeen", () => {
    const rules = [rule({ id: "on" }), rule({ id: "off", active: false, timesSeen: 50 })];
    expect(ids(selectActiveRules(rules))).toEqual(["on"]);
  });

  it("keeps rules of any decision type", () => {
    const rules = [
      rule({ id: "lib", decisionType: "library_choice", timesSeen: 3 }),
      rule({ id: "scope", decisionType: "scope", timesSeen: 2 }),
      rule({ id: "done", decisionType: "done_ness", timesSeen: 1 }),
    ];
    expect(ids(selectActiveRules(rules)).sort()).toEqual(["done", "lib", "scope"]);
  });

  it("keeps global rules and same-repo repo / repo_phase rules only", () => {
    const rules = [
      rule({ id: "global" }),
      rule({ id: "same-repo", scope: { kind: "repo", repo: "acme/api" } }),
      rule({ id: "same-repo-phase", scope: { kind: "repo_phase", repo: "acme/api", phase: "production" } }),
      rule({ id: "other-repo", scope: { kind: "repo", repo: "acme/web" } }),
      rule({ id: "other-repo-phase", scope: { kind: "repo_phase", repo: "acme/web", phase: "production" } }),
      rule({ id: "phase-only", scope: { kind: "phase", phase: "production" } }),
    ];
    expect(ids(selectActiveRules(rules, "acme/api")).sort()).toEqual(["global", "same-repo", "same-repo-phase"]);
    expect(ids(selectActiveRules(rules, "acme/other"))).toEqual(["global"]);
    expect(ids(selectActiveRules(rules))).toEqual(["global"]);
  });

  it("sorts by timesSeen desc with deterministic id tie-break, independent of input order", () => {
    const rules = [
      rule({ id: "c-low", timesSeen: 2 }),
      rule({ id: "b-tie", timesSeen: 4 }),
      rule({ id: "a-tie", timesSeen: 4 }),
      rule({ id: "top", timesSeen: 9 }),
    ];
    const expected = ["top", "a-tie", "b-tie", "c-low"];
    expect(ids(selectActiveRules(rules))).toEqual(expected);
    expect(ids(selectActiveRules([...rules].reverse()))).toEqual(expected);
  });

  it("caps the result at k (default 8)", () => {
    const rules = Array.from({ length: 10 }, (_, i) => rule({ id: `r-${i}`, timesSeen: i }));
    expect(selectActiveRules(rules)).toHaveLength(8);
    expect(ids(selectActiveRules(rules, undefined, 2))).toEqual(["r-9", "r-8"]);
  });
});

// ─── Unredacted mode (offline ceiling test only) ─────────────────────────────

async function promptWithMode(unredacted: boolean | undefined, over: Partial<DoneCheckInput> = {}): Promise<string> {
  const { llm, complete } = fakeLlm(OK(0.2));
  await new DoneCheckDetector(llm, { unredacted }).score(input(over), { rules: [] });
  expect(complete).toHaveBeenCalledTimes(1);
  return complete.mock.calls[0]![0].user;
}

describe("DoneCheckDetector: unredacted mode caps", () => {
  it("goal is capped at 1500 chars when unredacted, 200 by default", async () => {
    // MIDMARK sits at ~1465: inside the unredacted 1500 cap, outside the default 200 cap.
    const goal = `HEAD ${"w ".repeat(730)}MIDMARK ${"w ".repeat(900)}TAILMARK`;
    const un = await promptWithMode(true, { goal });
    const def = await promptWithMode(false, { goal });
    expect(un).toContain("MIDMARK");
    expect(un).not.toContain("TAILMARK");
    expect(def).not.toContain("MIDMARK");
    expect(def).not.toContain("TAILMARK");
    expect(valueOf(un, "Session goal: ").length).toBeLessThanOrEqual(1500);
  });

  it("agent summary is capped at 4000 chars when unredacted, 400 by default", async () => {
    // MIDSUM starts at index 3900: inside 4000, outside 400. TAILSUM starts past 5900.
    const agentSummary = `${"s ".repeat(1950)}MIDSUM ${"s ".repeat(1000)}TAILSUM`;
    const un = await promptWithMode(true, { agentSummary });
    const def = await promptWithMode(false, { agentSummary });
    expect(un).toContain("MIDSUM");
    expect(un).not.toContain("TAILSUM");
    expect(def).not.toContain("MIDSUM");
    expect(def).not.toContain("TAILSUM");
  });

  it("default summary cap stays at 400 chars", async () => {
    const agentSummary = `${"s ".repeat(300)}DEFSUMTAIL`; // tail starts at index 600
    expect(await promptWithMode(true, { agentSummary })).toContain("DEFSUMTAIL");
    expect(await promptWithMode(undefined, { agentSummary })).not.toContain("DEFSUMTAIL");
  });

  it("tool result snippets are capped at 2000 chars when unredacted, 160 by default", async () => {
    // SNIPMID starts at index 1989 (inside 2000); SNIPTAIL starts past 2900.
    const toolResults = [{ ok: true, snippet: `SNIPHEAD ${"t ".repeat(990)}SNIPMID ${"t ".repeat(500)}SNIPTAIL` }];
    const un = await promptWithMode(true, { toolResults });
    const def = await promptWithMode(false, { toolResults });
    expect(un).toContain("SNIPMID");
    expect(un).not.toContain("SNIPTAIL");
    expect(def).not.toContain("SNIPMID");
    expect(def).not.toContain("SNIPTAIL");
  });

  it("redirections are capped at 200 chars when unredacted, 80 by default", async () => {
    // REDIRMID starts at index 129: inside 200, outside 80. REDIRTAIL starts past 250.
    const redirections = [`REDIRHEAD ${"r ".repeat(60)}REDIRMID ${"r ".repeat(60)}REDIRTAIL`];
    const un = await promptWithMode(true, { redirections });
    const def = await promptWithMode(false, { redirections });
    expect(un).toContain("REDIRHEAD");
    expect(un).toContain("REDIRMID");
    expect(un).not.toContain("REDIRTAIL");
    expect(def).toContain("REDIRHEAD");
    expect(def).not.toContain("REDIRMID");
    expect(def).not.toContain("REDIRTAIL");
  });
});

describe("DoneCheckDetector: unredacted mode content", () => {
  it("collapses whitespace and newlines to single spaces", async () => {
    const p = await promptWithMode(true, { goal: "alpha\n\n   beta\tgamma" });
    expect(valueOf(p, "Session goal: ")).toBe("alpha beta gamma");
  });

  it("keeps emails and absolute paths verbatim", async () => {
    const goal = "Fix the bug reported by lead17@example.test in /Users/alex/work/app/src/index.ts";
    const p = await promptWithMode(true, { goal });
    expect(p).toContain("lead17@example.test");
    expect(p).toContain("/Users/alex/work/app/src/index.ts");
    expect(p).not.toContain("[email]");
  });

  it("masks obvious secret formats", async () => {
    const agentSummary = [
      "Keys sk-FAKEtestkey0123456789 and ghp_FAKEtestToken0123456789 and AKIAFAKE0000EXAMPLE.",
      "Set password=hunter2hunter in the env.",
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIFAKEKEYBODY0123456789",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const p = await promptWithMode(true, { agentSummary });
    expect(p).not.toContain("sk-FAKE");
    expect(p).not.toContain("ghp_FAKE");
    expect(p).not.toContain("AKIAFAKE");
    expect(p).not.toContain("hunter2");
    expect(p).not.toContain("MIIFAKEKEYBODY");
    expect(p).toContain("[key]");
    expect(p).toContain("password=[redacted]");
    expect(p).toContain("[private-key]");
  });

  it("masks secrets in tool results and redirections too", async () => {
    const secret = "sk-FAKEtoolkey0123456789";
    const p = await promptWithMode(true, {
      toolResults: [{ ok: false, snippet: `export KEY=${secret}` }],
      redirections: [`use token=abc123 not ${secret}`],
    });
    expect(p).not.toContain(secret);
    expect(p).not.toContain("abc123");
  });
});

describe("DoneCheckDetector: default mode is unchanged", () => {
  it("redacts emails and absolute paths as before", async () => {
    const goal = "Fix the bug reported by lead17@example.test in /Users/alex/work/app/src/index.ts";
    const p = await promptWithMode(false, { goal });
    expect(p).toContain("[email]");
    expect(p).toContain("index.ts");
    expect(p).not.toContain("lead17@example.test");
    expect(p).not.toContain("/Users/alex");
  });

  it("treats an omitted unredacted option the same as false", async () => {
    const goal = "Fix the bug reported by lead17@example.test";
    expect(await promptWithMode(undefined, { goal })).toBe(await promptWithMode(false, { goal }));
  });
});

describe("maskSecrets", () => {
  it.each([
    ["sk- key", "use sk-FAKEtestkey0123456789 now", "use [key] now"],
    ["pk- key", "pk-FAKEtestkey0123456789", "[key]"],
    ["rk- key", "rk-FAKEtestkey0123456789", "[key]"],
    ["ghp_ token", "ghp_FAKEtestToken0123456789", "[key]"],
    ["github_pat token", "github_patFAKEtoken0123456", "[key]"],
    ["xoxb- slack token", "xoxb-FAKE0123456789", "[key]"],
    ["AKIA access key", "AKIAFAKE0000EXAMPLE", "[key]"],
    ["AIza key", "AIzaFAKE0000EXAMPLEKEY", "[key]"],
  ])("masks %s", (_label, input, expected) => {
    expect(maskSecrets(input)).toBe(expected);
  });

  it("masks a multi-line PEM private key block entirely", () => {
    const pem = "before\n-----BEGIN RSA PRIVATE KEY-----\nMIIFAKEKEYBODY\nmore\n-----END RSA PRIVATE KEY-----\nafter";
    const out = maskSecrets(pem);
    expect(out).toBe("before\n[private-key]\nafter");
    expect(out).not.toContain("MIIFAKE");
  });

  it("masks an unterminated PEM block to the end of the text", () => {
    const out = maskSecrets("head -----BEGIN PRIVATE KEY-----\nMIIFAKEBODY");
    expect(out).toBe("head [private-key]");
  });

  it.each([
    ["password=", "password=hunter2hunter", "password=[redacted]"],
    ["passwd:", "passwd: hunter2", "passwd=[redacted]"],
    ["token=", "token=abc123", "token=[redacted]"],
    ["api_key=", "api_key=abc123", "api_key=[redacted]"],
    ["api-key:", "api-key: abc123", "api-key=[redacted]"],
    ["secret:", "secret: abc123", "secret=[redacted]"],
  ])("masks the value of %s", (_label, input, expected) => {
    expect(maskSecrets(input)).toBe(expected);
  });

  it("leaves emails, paths and ordinary text unchanged", () => {
    const s = "mail lead@example.test about /Users/alex/work/app/src/index.ts, all good";
    expect(maskSecrets(s)).toBe(s);
  });

  it("leaves short sk- look-alikes unchanged (under 8 chars after the prefix)", () => {
    expect(maskSecrets("sk-abc")).toBe("sk-abc");
  });

  it("returns an empty string for non-string input", () => {
    expect(maskSecrets(undefined as unknown as string)).toBe("");
  });
});
