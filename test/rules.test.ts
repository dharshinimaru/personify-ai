import { describe, it, expect, vi } from "vitest";
import type { Decision, DecisionType } from "../src/shared/schema.js";
import { extractRules } from "../src/engine/rules.js";
import type { LlmClient } from "../src/engine/llm.js";

type CompleteArgs = Parameters<LlmClient["complete"]>[0];

const USER_ID = "user-private-7f3a";

function decision(p: Partial<Decision> & { id: string }): Decision {
  return {
    userId: USER_ID,
    timestamp: "2026-01-15T09:00:00.000Z",
    source: "history",
    agent: "claude_code",
    type: "library_choice" as DecisionType,
    context: { repo: "alpha", stack: ["ts"], phase: "unknown" },
    options: ["redis", "in-memory cache"],
    chosen: "in-memory cache",
    signal: "answer",
    outcome: { status: "kept" },
    ...p,
  };
}

/** Fake LLM: every call returns the same canned JSON value. */
function llmReturning(value: unknown): LlmClient & { complete: ReturnType<typeof vi.fn> } {
  return { complete: vi.fn(async (_args: CompleteArgs) => JSON.stringify(value)) };
}

/** Fake LLM with a custom reply function. */
function llmWith(reply: (args: CompleteArgs) => string | Promise<string>) {
  return { complete: vi.fn(async (args: CompleteArgs) => reply(args)) };
}

const promptsOf = (llm: { complete: ReturnType<typeof vi.fn> }): string[] =>
  llm.complete.mock.calls.map((c) => (c[0] as CompleteArgs).user);

describe("extractRules: clustering", () => {
  it("clusters by type and by type+repo; one LLM call per qualifying cluster", async () => {
    const llm = llmReturning([]);
    await extractRules(
      [
        decision({ id: "d1", timestamp: "2026-01-01T00:00:00.000Z", context: { repo: "alpha", stack: [], phase: "unknown" } }),
        decision({ id: "d2", timestamp: "2026-01-02T00:00:00.000Z", context: { repo: "alpha", stack: [], phase: "unknown" } }),
        decision({ id: "d3", type: "scope", options: ["only this", "more"], chosen: "only this", context: { repo: "alpha", stack: [], phase: "unknown" } }),
      ],
      llm,
    );
    // library_choice global (2) + library_choice alpha (2). The single scope decision is below minCluster.
    expect(llm.complete).toHaveBeenCalledTimes(2);
    const prompts = promptsOf(llm);
    expect(prompts.every((p) => p.includes("Decision type: library_choice"))).toBe(true);
    expect(prompts.some((p) => p.includes("Scope of this batch: across all repos"))).toBe(true);
    expect(prompts.some((p) => p.includes("Scope of this batch: repo-specific (repo: alpha)"))).toBe(true);
  });

  it("separates repos into their own clusters", async () => {
    const llm = llmReturning([]);
    await extractRules(
      [
        decision({ id: "a1", context: { repo: "alpha", stack: [], phase: "unknown" } }),
        decision({ id: "a2", context: { repo: "alpha", stack: [], phase: "unknown" } }),
        decision({ id: "b1", context: { repo: "beta", stack: [], phase: "unknown" } }),
        decision({ id: "b2", context: { repo: "beta", stack: [], phase: "unknown" } }),
      ],
      llm,
    );
    // global(4) + alpha(2) + beta(2)
    expect(llm.complete).toHaveBeenCalledTimes(3);
    const prompts = promptsOf(llm);
    expect(prompts.filter((p) => p.includes("repo: alpha)")).length).toBe(1);
    expect(prompts.filter((p) => p.includes("repo: beta)")).length).toBe(1);
  });

  it("respects minCluster, and exempts destructive clusters from it", async () => {
    const none = llmReturning([]);
    await extractRules(
      [decision({ id: "d1" }), decision({ id: "d2" })],
      none,
      { minCluster: 3 },
    );
    expect(none.complete).not.toHaveBeenCalled();

    const destructive = llmReturning([]);
    await extractRules(
      [decision({ id: "x1", type: "destructive", options: [], chosen: "no", context: { repo: "beta", stack: [], phase: "unknown" } })],
      destructive,
      { minCluster: 5 },
    );
    // global destructive (1) + beta destructive (1), both exempt.
    expect(destructive.complete).toHaveBeenCalledTimes(2);
    expect(promptsOf(destructive).every((p) => p.includes("Decision type: destructive"))).toBe(true);
  });

  it("skips decisions that have no chosen answer when counting cluster size", async () => {
    const llm = llmReturning([]);
    await extractRules(
      [decision({ id: "d1" }), decision({ id: "d2", chosen: undefined })],
      llm,
    );
    expect(llm.complete).not.toHaveBeenCalled();
  });

  it("decisions without a repo only produce the global cluster", async () => {
    const llm = llmReturning([]);
    await extractRules(
      [
        decision({ id: "n1", context: { stack: [], phase: "unknown" } }),
        decision({ id: "n2", context: { stack: [], phase: "unknown" } }),
      ],
      llm,
    );
    expect(llm.complete).toHaveBeenCalledTimes(1);
    expect(promptsOf(llm)[0]).toContain("across all repos");
  });

  it("sends at most 40 of the most recent decisions per cluster", async () => {
    const llm = llmReturning([]);
    const many = Array.from({ length: 45 }, (_, i) =>
      decision({
        id: `m${i}`,
        timestamp: new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString(),
        context: { stack: [], phase: "unknown" },
      }),
    );
    await extractRules(many, llm);
    const prompt = promptsOf(llm)[0]!;
    expect(prompt).toContain('"i":39');
    expect(prompt).not.toContain('"i":40');
  });
});

describe("extractRules: privacy of the prompt", () => {
  it("only sends redacted decision fields; no ids, timestamps, or user ids", async () => {
    const llm = llmReturning([]);
    await extractRules(
      [
        decision({ id: "dec-SECRET-ID-123", timestamp: "2031-07-04T12:34:56.000Z", chosen: "in-memory cache" }),
        decision({ id: "dec-OTHER-ID-456", timestamp: "2031-07-05T12:34:56.000Z", chosen: "redis" }),
      ],
      llm,
    );
    const prompt = promptsOf(llm)[0]!;
    expect(prompt).not.toContain("dec-SECRET-ID-123");
    expect(prompt).not.toContain("dec-OTHER-ID-456");
    expect(prompt).not.toContain("2031-07-04");
    expect(prompt).not.toContain("2031-07-05");
    expect(prompt).not.toContain(USER_ID);
    expect(prompt).toContain("in-memory cache");
    expect(prompt).toContain("redis");
  });

  it("the system prompt asks for JSON only and does not contain decision data", async () => {
    const llm = llmReturning([]);
    await extractRules([decision({ id: "d1" }), decision({ id: "d2" })], llm);
    const args = llm.complete.mock.calls[0]![0] as CompleteArgs;
    expect(args.system).toMatch(/Return ONLY a JSON array/);
    expect(args.system).not.toContain("dec-");
  });
});

describe("extractRules: LLM output handling", () => {
  it("malformed LLM output yields no rules", async () => {
    const replies = ["I cannot help with that.", "", "not json at all", '{"foo":1}', "[1,2,3]", "null"];
    for (const reply of replies) {
      const llm = llmWith(() => reply);
      const rules = await extractRules([decision({ id: "d1" }), decision({ id: "d2" })], llm);
      expect(rules).toEqual([]);
    }
  });

  it("rules with no valid sourceIndexes are dropped", async () => {
    const llm = llmReturning([
      { text: "no index", sourceIndexes: [] },
      { text: "bad index", sourceIndexes: [99, -1, 0.5, "0"] },
      { text: "no field" },
      { text: "ok rule", sourceIndexes: [0] },
    ]);
    const rules = await extractRules([decision({ id: "d1" }), decision({ id: "d2" })], llm);
    expect(rules.map((r) => r.text)).toEqual(expect.arrayContaining(["ok rule"]));
    expect(rules.map((r) => r.text)).not.toContain("no index");
    expect(rules.map((r) => r.text)).not.toContain("bad index");
    expect(rules.map((r) => r.text)).not.toContain("no field");
  });

  it("accepts the rules array wrapped in an object", async () => {
    const llm = llmReturning({ rules: [{ text: "prefer existing libraries", sourceIndexes: [0] }] });
    const rules = await extractRules([decision({ id: "d1" }), decision({ id: "d2" })], llm);
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.every((r) => r.text === "prefer existing libraries")).toBe(true);
  });

  it("caps rules per cluster at 8", async () => {
    const llm = llmReturning(
      Array.from({ length: 12 }, (_, i) => ({ text: `rule number ${i}`, sourceIndexes: [0] })),
    );
    const rules = await extractRules([decision({ id: "d1" }), decision({ id: "d2" })], llm, { minCluster: 2 });
    // global cluster and alpha cluster both get the same reply; check the global one
    const globalRules = rules.filter((r) => r.scope.kind === "global");
    expect(globalRules.length).toBe(8);
  });

  it("an LLM throw for one cluster does not fail the others", async () => {
    const llm = llmWith((args) => {
      if (args.user.includes("repo: alpha")) throw new Error("boom");
      return JSON.stringify([{ text: "prefer existing libraries", sourceIndexes: [0, 1] }]);
    });
    const decisions = [
      decision({ id: "a1", context: { repo: "alpha", stack: [], phase: "unknown" } }),
      decision({ id: "a2", context: { repo: "alpha", stack: [], phase: "unknown" } }),
      decision({ id: "b1", context: { repo: "beta", stack: [], phase: "unknown" } }),
      decision({ id: "b2", context: { repo: "beta", stack: [], phase: "unknown" } }),
    ];
    const rules = await extractRules(decisions, llm);
    expect(llm.complete).toHaveBeenCalledTimes(3);
    expect(rules.some((r) => r.scope.kind === "global")).toBe(true);
    expect(rules.some((r) => r.scope.kind === "repo" && r.scope.repo === "beta")).toBe(true);
    expect(rules.some((r) => r.scope.kind === "repo" && r.scope.repo === "alpha")).toBe(false);
  });

  it("if every cluster throws, returns an empty list instead of rejecting", async () => {
    const llm = llmWith(() => {
      throw new Error("network down");
    });
    await expect(extractRules([decision({ id: "d1" }), decision({ id: "d2" })], llm)).resolves.toEqual([]);
  });
});

describe("extractRules: scope and strength", () => {
  it("forces scope from the cluster: a repo cluster cannot yield a global rule", async () => {
    const decisions = [
      decision({ id: "a1", context: { repo: "alpha", stack: [], phase: "unknown" } }),
      decision({ id: "a2", context: { repo: "alpha", stack: [], phase: "unknown" } }),
    ];
    const llm = llmWith((args) =>
      args.user.includes("repo: alpha")
        ? JSON.stringify([{ text: "always use vitest", scope: "global", strength: "weak", sourceIndexes: [0, 1] }])
        : "[]",
    );
    const rules = await extractRules(decisions, llm);
    const alpha = rules.find((r) => r.text === "always use vitest");
    expect(alpha?.scope).toEqual({ kind: "repo", repo: "alpha" });
  });

  it("drops a rule the model calls repo-specific inside the global cluster (no repo named)", async () => {
    const decisions = [
      decision({ id: "a1", context: { repo: "alpha", stack: [], phase: "unknown" } }),
      decision({ id: "a2", context: { repo: "alpha", stack: [], phase: "unknown" } }),
    ];
    const llm = llmWith((args) =>
      args.user.includes("across all repos")
        ? JSON.stringify([{ text: "always use vitest", scope: "repo", strength: "weak", sourceIndexes: [0] }])
        : "[]",
    );
    const rules = await extractRules(decisions, llm);
    expect(rules.find((r) => r.text === "always use vitest")).toBeUndefined();
  });

  it("a strong rule from a repo cluster is downgraded to repo_specific; unknown strength becomes weak", async () => {
    const decisions = [
      decision({ id: "a1", context: { repo: "alpha", stack: [], phase: "unknown" } }),
      decision({ id: "a2", context: { repo: "alpha", stack: [], phase: "unknown" } }),
    ];
    const llm = llmWith((args) =>
      args.user.includes("repo: alpha")
        ? JSON.stringify([
            { text: "rule strong in repo", strength: "strong", sourceIndexes: [0, 1] },
            { text: "rule with bogus strength", strength: "mega", sourceIndexes: [0, 1] },
          ])
        : "[]",
    );
    const rules = await extractRules(decisions, llm);
    expect(rules.find((r) => r.text === "rule strong in repo")?.strength).toBe("repo_specific");
    expect(rules.find((r) => r.text === "rule with bogus strength")?.strength).toBe("weak");
  });
});

describe("extractRules: text and conditions", () => {
  it("redacts rule text and keeps it at or under 120 characters", async () => {
    const llm = llmReturning([
      { text: "Always use /home/alice/proj/src/app.ts for config", sourceIndexes: [0] },
      { text: "Contact dev@example.com before changing auth", sourceIndexes: [0] },
      { text: "word ".repeat(80), sourceIndexes: [0] },
    ]);
    const rules = await extractRules([decision({ id: "d1" }), decision({ id: "d2" })], llm);
    const texts = rules.map((r) => r.text);
    expect(texts).toContain("Always use app.ts for config");
    expect(texts.some((t) => t.includes("[email]"))).toBe(true);
    expect(texts.some((t) => t.includes("dev@example.com"))).toBe(false);
    for (const t of texts) expect(t.length).toBeLessThanOrEqual(120);
    const long = texts.find((t) => t.startsWith("word"));
    expect(long).toBeDefined();
    expect(long!.endsWith("…")).toBe(true);
  });

  it("drops rules whose text is too short after redaction", async () => {
    const llm = llmReturning([
      { text: "ok", sourceIndexes: [0] },
      { text: "   ", sourceIndexes: [0] },
      { text: "keep this one", sourceIndexes: [0] },
    ]);
    const rules = await extractRules([decision({ id: "d1" }), decision({ id: "d2" })], llm);
    const texts = rules.map((r) => r.text);
    expect(texts).toContain("keep this one");
    expect(texts).not.toContain("ok");
  });

  it("keeps at most 4 short string conditions and drops non-strings", async () => {
    const llm = llmReturning([
      {
        text: "prefer existing libraries",
        conditions: ["a", 1, "b", "c", "d", "e", "f"],
        sourceIndexes: [0],
      },
    ]);
    const rules = await extractRules([decision({ id: "d1" }), decision({ id: "d2" })], llm);
    const r = rules.find((x) => x.text === "prefer existing libraries");
    expect(r?.conditions).toEqual(["a", "b", "c", "d"]);
  });
});

describe("extractRules: ids, dedupe, and pointers", () => {
  it("produces deterministic ids across runs", async () => {
    const reply = [{ text: "prefer existing libraries", sourceIndexes: [0] }];
    const decisions = [decision({ id: "d1" }), decision({ id: "d2" })];
    const first = await extractRules(decisions, llmReturning(reply));
    const second = await extractRules(decisions, llmReturning(reply));
    expect(first.map((r) => r.id)).toEqual(second.map((r) => r.id));
    expect(first.length).toBeGreaterThan(0);
    for (const r of first) expect(r.id).toMatch(/^[0-9a-f]{40}$/);
  });

  it("changes the id when the text or the decision type changes", async () => {
    const decisions = [decision({ id: "d1" }), decision({ id: "d2" })];
    const a = await extractRules(decisions, llmReturning([{ text: "rule one", sourceIndexes: [0] }]));
    const b = await extractRules(decisions, llmReturning([{ text: "rule two", sourceIndexes: [0] }]));
    expect(a[0]!.id).not.toBe(b[0]!.id);
  });

  it("dedupes identical rules, keeping the one with the larger timesSeen", async () => {
    const llm = llmReturning([
      { text: "prefer existing libraries", sourceIndexes: [0] },
      { text: "prefer existing libraries", sourceIndexes: [0, 1] },
    ]);
    const rules = await extractRules([decision({ id: "d1" }), decision({ id: "d2" })], llm);
    const matches = rules.filter((r) => r.text === "prefer existing libraries" && r.scope.kind === "global");
    expect(matches.length).toBe(1);
    expect(matches[0]!.timesSeen).toBe(2);
  });

  it("sourceDecisionIds contains only decision ids, never copies of decision content", async () => {
    const llm = llmReturning([{ text: "prefer existing libraries", sourceIndexes: [0, 1] }]);
    const rules = await extractRules(
      [decision({ id: "dec-one", chosen: "in-memory cache" }), decision({ id: "dec-two", chosen: "redis" })],
      llm,
    );
    const r = rules.find((x) => x.text === "prefer existing libraries" && x.scope.kind === "global")!;
    expect([...r.sourceDecisionIds].sort()).toEqual(["dec-one", "dec-two"]);
    for (const id of r.sourceDecisionIds) expect(typeof id).toBe("string");
    expect(JSON.stringify(r)).not.toContain("in-memory cache");
  });

  it("computes timesSeen from distinct cited decisions and lastSeen from the newest cited one", async () => {
    // sources are sorted newest-first: index 0 = T3, index 1 = T2, index 2 = T1
    const decisions = [
      decision({ id: "t1", timestamp: "2026-01-01T00:00:00.000Z" }),
      decision({ id: "t2", timestamp: "2026-02-01T00:00:00.000Z" }),
      decision({ id: "t3", timestamp: "2026-03-01T00:00:00.000Z" }),
    ];
    const llm = llmReturning([{ text: "prefer existing libraries", sourceIndexes: [1, 2, 2] }]);
    const rules = await extractRules(decisions, llm);
    const r = rules.find((x) => x.text === "prefer existing libraries" && x.scope.kind === "global")!;
    expect(r.timesSeen).toBe(2);
    expect(r.lastSeen).toBe("2026-02-01T00:00:00.000Z");
    expect([...r.sourceDecisionIds].sort()).toEqual(["t1", "t2"]);
  });

  it("new rules start unconfirmed and active", async () => {
    const rules = await extractRules(
      [decision({ id: "d1" }), decision({ id: "d2" })],
      llmReturning([{ text: "prefer existing libraries", sourceIndexes: [0] }]),
    );
    expect(rules.length).toBeGreaterThan(0);
    for (const r of rules) {
      expect(r.confirmedByUser).toBe(false);
      expect(r.active).toBe(true);
      expect(r.decisionType).toBe("library_choice");
    }
  });
});
