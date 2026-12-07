import { describe, it, expect, vi } from "vitest";
import {
  ObjectionDetector,
  redirectionsFor,
  selectRules,
  similarRejects,
  summarizeGoal,
  type ObjectionEvidence,
  type ObjectionInput,
} from "../src/engine/objection.js";
import { LOCAL_MODEL, type LlmClient } from "../src/engine/llm.js";
import type { Decision, Rule } from "../src/shared/schema.js";

type CompleteArgs = Parameters<LlmClient["complete"]>[0];

/** Fake LLM. A string reply resolves with that text; a function overrides the whole behavior. */
function fakeLlm(reply: string | ((args: CompleteArgs) => Promise<string>) = "{}") {
  const impl = typeof reply === "string" ? async (_args: CompleteArgs) => reply : reply;
  const complete = vi.fn(impl);
  const llm = { complete } as unknown as LlmClient;
  return { llm, complete };
}

const OK = (p: number, extra: Record<string, unknown> = {}) => JSON.stringify({ p_object: p, ruleIds: [], ...extra });

function input(over: Partial<ObjectionInput> = {}): ObjectionInput {
  return {
    type: "library_choice",
    context: { repo: "acme/api", stack: ["node", "ts"], phase: "production" },
    options: ["redis", "in-memory"],
    proposed: "Edit: src/cache/layer.ts",
    goal: "Speed up the cache layer",
    redirections: [],
    recentActions: [],
    ...over,
  };
}

const EMPTY: ObjectionEvidence = { rules: [], similarRejects: [] };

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

function decision(over: Partial<Decision> & { id: string }): Decision {
  return {
    userId: "user-default",
    timestamp: "2026-01-01T00:00:00.000Z",
    source: "live",
    type: "library_choice",
    context: { stack: [], phase: "unknown" },
    options: [],
    outcome: { status: "pending" },
    ...over,
  };
}

/** Actual rejects are signal correction/revert (or an unknown/other signal that is not accept or multi-option answer). */
const reject = (over: Partial<Decision> & { id: string }): Decision =>
  decision({ signal: "correction", ...over });

async function promptFor(i: ObjectionInput, ev: ObjectionEvidence = EMPTY): Promise<string> {
  const { llm, complete } = fakeLlm(OK(0.2));
  await new ObjectionDetector(llm).score(i, ev);
  expect(complete).toHaveBeenCalledTimes(1);
  return complete.mock.calls[0]![0].user;
}

describe("ObjectionDetector: credential red line short-circuit", () => {
  it("returns pObject 1 with the red line name and never calls the LLM", async () => {
    const { llm, complete } = fakeLlm(OK(0.1));
    const score = await new ObjectionDetector(llm).score(
      input({ proposed: "Bash: security dump-keychain" }),
      EMPTY,
    );
    expect(score.pObject).toBe(1);
    expect(score.ruleIds).toEqual([]);
    expect(score.redLine).toBe("keychain_command");
    expect(complete).not.toHaveBeenCalled();
  });

  it("short-circuits even when rethrow is enabled and a baseRate is given", async () => {
    const { llm, complete } = fakeLlm(OK(0.1));
    const score = await new ObjectionDetector(llm, { rethrow: true }).score(
      input({ proposed: "Read: ~/.ssh/id_ed25519", baseRate: 0.05 }),
      EMPTY,
    );
    expect(score.pObject).toBe(1);
    expect(score.redLine).toBeDefined();
    expect(complete).not.toHaveBeenCalled();
  });
});

describe("ObjectionDetector: normal path parsing", () => {
  it("parses p_object, ruleIds and rationale, and uses the Sonnet model", async () => {
    const { llm, complete } = fakeLlm(
      JSON.stringify({ p_object: 0.42, ruleIds: ["rule-a"], rationale: "Conflicts with the no-new-deps rule." }),
    );
    const ev: ObjectionEvidence = { rules: [rule({ id: "rule-a" })], similarRejects: [] };
    const score = await new ObjectionDetector(llm).score(input(), ev);
    expect(score.pObject).toBe(0.42);
    expect(score.ruleIds).toEqual(["rule-a"]);
    expect(score.rationale).toBe("Conflicts with the no-new-deps rule.");
    expect(score).not.toHaveProperty("redLine");
    expect(complete.mock.calls[0]![0].model).toBe(LOCAL_MODEL);
  });

  it.each([
    ["above 1", 1.7, 1],
    ["below 0", -0.3, 0],
    ["exactly 0", 0, 0],
    ["exactly 1", 1, 1],
  ])("clamps p_object %s", async (_label, raw, expected) => {
    const { llm } = fakeLlm(OK(raw));
    expect((await new ObjectionDetector(llm).score(input(), EMPTY)).pObject).toBe(expected);
  });

  it("accepts a numeric string for p_object", async () => {
    const { llm } = fakeLlm('{"p_object":"0.8"}');
    expect((await new ObjectionDetector(llm).score(input(), EMPTY)).pObject).toBe(0.8);
  });

  it("filters ruleIds to ids present in the evidence and drops non-strings", async () => {
    const { llm } = fakeLlm(JSON.stringify({ p_object: 0.5, ruleIds: ["rule-a", "rule-ghost", 7, null, "rule-b"] }));
    const ev: ObjectionEvidence = {
      rules: [rule({ id: "rule-a" }), rule({ id: "rule-b" })],
      similarRejects: [],
    };
    expect((await new ObjectionDetector(llm).score(input(), ev)).ruleIds).toEqual(["rule-a", "rule-b"]);
  });

  it("returns empty ruleIds when ruleIds is not an array", async () => {
    const { llm } = fakeLlm('{"p_object":0.5,"ruleIds":"rule-a"}');
    const ev: ObjectionEvidence = { rules: [rule({ id: "rule-a" })], similarRejects: [] };
    expect((await new ObjectionDetector(llm).score(input(), ev)).ruleIds).toEqual([]);
  });

  it("caps rationale at 160 chars and makes it single-line", async () => {
    const long = `first line of text\nsecond line ${"padding words ".repeat(40)}\n\tthird`;
    const { llm } = fakeLlm(JSON.stringify({ p_object: 0.3, rationale: long }));
    const { rationale } = await new ObjectionDetector(llm).score(input(), EMPTY);
    expect(rationale).toBeDefined();
    expect(rationale!.length).toBeLessThanOrEqual(160);
    expect(rationale).not.toMatch(/[\r\n\t]/);
  });

  it("omits rationale when it is missing or blank", async () => {
    const { llm: a } = fakeLlm('{"p_object":0.2}');
    expect(await new ObjectionDetector(a).score(input(), EMPTY)).not.toHaveProperty("rationale");
    const { llm: b } = fakeLlm('{"p_object":0.2,"rationale":"   "}');
    expect(await new ObjectionDetector(b).score(input(), EMPTY)).not.toHaveProperty("rationale");
  });
});

describe("ObjectionDetector: fallback to baseRate or 0.1", () => {
  it.each([
    ["plain prose", "I would probably object."],
    ["empty text", ""],
    ["a non-numeric p_object", '{"p_object":"high"}'],
    ["p_object missing", '{"ruleIds":[]}'],
    ["p_object null", '{"p_object":null}'],
    ["p_object boolean", '{"p_object":true}'],
    ["a top-level array", "[0.9]"],
    ["a JSON null", "null"],
  ])("uses baseRate when output is %s", async (_label, text) => {
    const { llm } = fakeLlm(text);
    const score = await new ObjectionDetector(llm).score(input({ baseRate: 0.37 }), EMPTY);
    expect(score).toEqual({ pObject: 0.37, ruleIds: [] });
  });

  it.each([
    ["an empty string", '{"p_object":""}'],
    ["a whitespace-only string", '{"p_object":"   "}'],
  ])("treats %s p_object as non-numeric and falls back", async (_label, text) => {
    const { llm } = fakeLlm(text);
    const score = await new ObjectionDetector(llm).score(input({ baseRate: 0.37 }), EMPTY);
    expect(score).toEqual({ pObject: 0.37, ruleIds: [] });
  });

  it("uses 0.1 when output is unparsable and no baseRate is given", async () => {
    const { llm } = fakeLlm("no idea");
    expect(await new ObjectionDetector(llm).score(input(), EMPTY)).toEqual({ pObject: 0.1, ruleIds: [] });
  });

  it("clamps an out-of-range baseRate in the fallback", async () => {
    const { llm: hi } = fakeLlm("garbage");
    expect((await new ObjectionDetector(hi).score(input({ baseRate: 2 }), EMPTY)).pObject).toBe(1);
    const { llm: lo } = fakeLlm("garbage");
    expect((await new ObjectionDetector(lo).score(input({ baseRate: -1 }), EMPTY)).pObject).toBe(0);
  });

  it("falls back when the LLM rejects and rethrow is off (default)", async () => {
    const { llm } = fakeLlm(async () => {
      throw new Error("upstream down");
    });
    const score = await new ObjectionDetector(llm).score(input({ baseRate: 0.25 }), EMPTY);
    expect(score).toEqual({ pObject: 0.25, ruleIds: [] });
  });

  it("rethrows LLM errors when rethrow is on", async () => {
    const err = new Error("upstream down");
    const { llm } = fakeLlm(async () => {
      throw err;
    });
    await expect(new ObjectionDetector(llm, { rethrow: true }).score(input(), EMPTY)).rejects.toBe(err);
  });
});

describe("ObjectionDetector: prompt contents", () => {
  it("includes the goal and the proposed action", async () => {
    const p = await promptFor(input({ goal: "Migrate billing to v2", proposed: "Edit: src/billing/v2.ts" }));
    expect(p).toContain("Session goal: Migrate billing to v2");
    expect(p).toContain("Proposed action: Edit: src/billing/v2.ts");
  });

  it("includes at most the last 3 redirections", async () => {
    const p = await promptFor(
      input({ redirections: ["ZERO-REDIR", "ONE-REDIR", "TWO-REDIR", "THREE-REDIR", "FOUR-REDIR"] }),
    );
    expect(p).not.toContain("ZERO-REDIR");
    expect(p).not.toContain("ONE-REDIR");
    expect(p).toContain("TWO-REDIR");
    expect(p).toContain("THREE-REDIR");
    expect(p).toContain("FOUR-REDIR");
  });

  it("includes at most the last 5 recent actions, oldest first", async () => {
    const actions = ["action-01", "action-02", "action-03", "action-04", "action-05", "action-06", "action-07"];
    const p = await promptFor(input({ recentActions: actions }));
    expect(p).not.toContain("action-01");
    expect(p).not.toContain("action-02");
    for (const a of actions.slice(2)) expect(p).toContain(`- ${a}`);
    expect(p.indexOf("action-03")).toBeLessThan(p.indexOf("action-07"));
  });

  it("includes at most 8 rules as id, strength and text only", async () => {
    const rules = Array.from({ length: 10 }, (_, i) =>
      rule({
        id: `rule-${String(i).padStart(2, "0")}`,
        text: `Rule body number ${String(i).padStart(2, "0")}`,
        strength: "weak",
        timesSeen: 42,
        scope: { kind: "repo", repo: "scoped-repo-name" },
        conditions: ["cond-marker-ZZZ"],
        sourceDecisionIds: ["dec-SRC-777"],
        lastSeen: "2025-05-05T00:00:00.000Z",
      }),
    );
    const p = await promptFor(input(), { rules, similarRejects: [] });
    for (let i = 0; i < 8; i++) {
      expect(p).toContain(`- [rule-${String(i).padStart(2, "0")}] (weak) Rule body number ${String(i).padStart(2, "0")}`);
    }
    expect(p).not.toContain("rule-08");
    expect(p).not.toContain("rule-09");
    expect(p).not.toContain("scoped-repo-name");
    expect(p).not.toContain("cond-marker-ZZZ");
    expect(p).not.toContain("dec-SRC-777");
    expect(p).not.toContain("timesSeen");
    expect(p).not.toMatch(/2025-05-05/);
  });

  it("includes at most 3 similar rejects", async () => {
    const rejects = ["reject-proposal-A", "reject-proposal-B", "reject-proposal-C", "reject-proposal-D"].map((t, i) =>
      reject({ id: `dec-${i}`, proposed: t, chosen: `alt-${i}` }),
    );
    const p = await promptFor(input(), { rules: [], similarRejects: rejects });
    expect(p).toContain("reject-proposal-A");
    expect(p).toContain("reject-proposal-B");
    expect(p).toContain("reject-proposal-C");
    expect(p).not.toContain("reject-proposal-D");
  });

  it("shows 'wanted instead' for a real alternative and omits it for placeholders", async () => {
    const real = reject({ id: "dec-real", proposed: "reject-line-REAL", chosen: "use-redis-instead" });
    const placeholder = reject({ id: "dec-ph", proposed: "reject-line-PH", chosen: "Interrupted" });
    const p = await promptFor(input(), { rules: [], similarRejects: [real, placeholder] });
    const realLine = p.split("\n").find((l) => l.includes("reject-line-REAL"))!;
    const phLine = p.split("\n").find((l) => l.includes("reject-line-PH"))!;
    expect(realLine).toContain("wanted instead: use-redis-instead");
    expect(phLine).toBeDefined();
    expect(phLine).not.toContain("wanted instead");
  });

  it("includes the base-rate sentence only when baseRate is given", async () => {
    const withRate = await promptFor(input({ baseRate: 0.37 }));
    expect(withRate).toContain("Historically about 37%");
    const without = await promptFor(input());
    expect(without).not.toContain("Historically");
  });

  it("contains no chosen text from non-reject examples", async () => {
    const i = input({ proposed: "add redis cache layer" });
    const pool = [
      decision({ id: "d-acc", signal: "accept", proposed: "ACCEPT-PROPOSED-TEXT", chosen: "ACCEPTED-CHOICE-TEXT" }),
      decision({
        id: "d-choice",
        signal: "answer",
        options: ["CHOICE-OPT-A", "CHOICE-OPT-B"],
        proposed: "CHOICE-PROPOSED-TEXT",
        chosen: "CHOICE-PICKED-TEXT",
      }),
      reject({ id: "d-rej", proposed: "add redis cache layer now", chosen: "reject-instead-text" }),
    ];
    const p = await promptFor(i, { rules: [], similarRejects: similarRejects(i, pool) });
    expect(p).not.toContain("ACCEPTED-CHOICE-TEXT");
    expect(p).not.toContain("ACCEPT-PROPOSED-TEXT");
    expect(p).not.toContain("CHOICE-PICKED-TEXT");
    expect(p).not.toContain("CHOICE-PROPOSED-TEXT");
    expect(p).toContain("reject-instead-text");
  });

  it("contains no decision ids, userId, or timestamps", async () => {
    const rejects = [
      reject({
        id: "dec-PRIVATE-ID-42",
        userId: "user-PRIVATE-99",
        timestamp: "2026-03-14T09:26:53.589Z",
        proposed: "some proposal",
        chosen: "some alternative",
      }),
    ];
    const p = await promptFor(input(), { rules: [], similarRejects: rejects });
    expect(p).toContain("some alternative");
    expect(p).not.toContain("dec-PRIVATE-ID-42");
    expect(p).not.toContain("user-PRIVATE-99");
    expect(p).not.toContain("2026-03-14");
    expect(p).not.toContain("09:26:53");
    expect(p).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it("redacts secrets (sk- key, email) from inputs", async () => {
    const p = await promptFor(
      input({
        goal: "Deploy with key sk-live0123456789ABCDEF for dev@example.com",
        proposed: "Bash: curl -H sk-live0123456789ABCDEF",
      }),
    );
    expect(p).not.toContain("sk-live0123456789ABCDEF");
    expect(p).not.toContain("dev@example.com");
    expect(p).toContain("[key]");
    expect(p).toContain("[email]");
  });

  it("sends the system prompt and the Sonnet model", async () => {
    const { llm, complete } = fakeLlm(OK(0.2));
    await new ObjectionDetector(llm).score(input(), EMPTY);
    const args = complete.mock.calls[0]![0];
    expect(args.model).toBe(LOCAL_MODEL);
    expect(args.system).toContain("OBJECT");
    expect(args.maxTokens).toBe(500);
  });
});

describe("selectRules", () => {
  const d = { type: "library_choice" as const, context: { repo: "acme/api", stack: [], phase: "production" as const } };

  it("keeps only active rules of the same decision type", () => {
    const rules = [
      rule({ id: "ok", timesSeen: 1 }),
      rule({ id: "inactive", active: false, timesSeen: 50 }),
      rule({ id: "other-type", decisionType: "scope", timesSeen: 50 }),
    ];
    expect(selectRules(d, rules).map((r) => r.id)).toEqual(["ok"]);
  });

  it("always includes global rules", () => {
    const rules = [rule({ id: "global" })];
    expect(selectRules({ ...d, context: { stack: [], phase: "unknown" } }, rules).map((r) => r.id)).toEqual(["global"]);
  });

  it("includes repo and repo_phase rules only when the repo matches", () => {
    const rules = [
      rule({ id: "same-repo", scope: { kind: "repo", repo: "acme/api" } }),
      rule({ id: "same-repo-phase", scope: { kind: "repo_phase", repo: "acme/api", phase: "production" } }),
      rule({ id: "other-repo", scope: { kind: "repo", repo: "acme/web" } }),
      rule({ id: "other-repo-phase", scope: { kind: "repo_phase", repo: "acme/web", phase: "production" } }),
    ];
    expect(selectRules(d, rules).map((r) => r.id).sort()).toEqual(["same-repo", "same-repo-phase"]);
    const noRepo = { ...d, context: { stack: [], phase: "unknown" as const } };
    expect(selectRules(noRepo, rules)).toEqual([]);
  });

  it("excludes phase-only rules", () => {
    const rules = [rule({ id: "phase-only", scope: { kind: "phase", phase: "production" } })];
    expect(selectRules(d, rules)).toEqual([]);
  });

  it("sorts by timesSeen desc with deterministic id tie-break, independent of input order", () => {
    const rules = [
      rule({ id: "c-low", timesSeen: 2 }),
      rule({ id: "b-tie", timesSeen: 4 }),
      rule({ id: "a-tie", timesSeen: 4 }),
      rule({ id: "top", timesSeen: 9, scope: { kind: "repo", repo: "acme/api" } }),
    ];
    const expected = ["top", "a-tie", "b-tie", "c-low"];
    expect(selectRules(d, rules).map((r) => r.id)).toEqual(expected);
    expect(selectRules(d, [...rules].reverse()).map((r) => r.id)).toEqual(expected);
  });

  it("caps the result at k (default 8)", () => {
    const rules = Array.from({ length: 10 }, (_, i) => rule({ id: `r-${i}`, timesSeen: i }));
    expect(selectRules(d, rules)).toHaveLength(8);
    expect(selectRules(d, rules, 2).map((r) => r.id)).toEqual(["r-9", "r-8"]);
  });
});

describe("similarRejects", () => {
  const d = {
    type: "library_choice" as const,
    context: { repo: "acme/api", stack: [], phase: "production" as const },
    proposed: "add redis cache layer",
  };

  it("returns only actual rejects (correction/revert), not accepts or multi-option answers", () => {
    const pool = [
      decision({ id: "acc", signal: "accept", proposed: "add redis cache layer" }),
      decision({
        id: "choice",
        signal: "answer",
        options: ["redis", "memory"],
        proposed: "add redis cache layer",
        chosen: "redis",
      }),
      reject({ id: "corr", proposed: "add redis cache layer" }),
      decision({ id: "rev", signal: "revert", proposed: "add redis" }),
    ];
    expect(similarRejects(d, pool, 10).map((p) => p.id).sort()).toEqual(["corr", "rev"]);
  });

  it("ranks same type > same repo > jaccard > recency", () => {
    const pool = [
      reject({ id: "P6-typeSame-jac0", type: "library_choice", context: { stack: [], phase: "unknown" }, proposed: "zzz" }),
      reject({ id: "P3-typeDiff-repo-jac-half", type: "scope", context: { repo: "acme/api", stack: [], phase: "unknown" }, proposed: "add redis" }),
      reject({ id: "P4-typeDiff-jac1", type: "scope", context: { stack: [], phase: "unknown" }, proposed: "add redis cache layer" }),
      reject({ id: "P5-typeSame-jac-half", type: "library_choice", context: { stack: [], phase: "unknown" }, proposed: "add redis" }),
      reject({ id: "P1-typeSame-repo-jac0", type: "library_choice", context: { repo: "acme/api", stack: [], phase: "unknown" }, proposed: "zzz" }),
      reject({ id: "P2-typeSame-jac1", type: "library_choice", context: { stack: [], phase: "unknown" }, proposed: "add redis cache layer" }),
    ];
    const order = similarRejects(d, pool, 10).map((p) => p.id);
    expect(order).toEqual([
      "P1-typeSame-repo-jac0",
      "P2-typeSame-jac1",
      "P5-typeSame-jac-half",
      "P6-typeSame-jac0",
      "P3-typeDiff-repo-jac-half",
      "P4-typeDiff-jac1",
    ]);
  });

  it("breaks score ties by recency (newer first)", () => {
    const pool = [
      reject({ id: "old", type: "scope", timestamp: "2026-01-01T00:00:00.000Z", proposed: "qqq" }),
      reject({ id: "new", type: "scope", timestamp: "2026-06-01T00:00:00.000Z", proposed: "qqq" }),
    ];
    expect(similarRejects(d, pool, 10).map((p) => p.id)).toEqual(["new", "old"]);
  });

  it("breaks full ties by id, deterministically, independent of pool order", () => {
    const a = reject({ id: "dec-a", type: "scope", timestamp: "2026-01-01T00:00:00.000Z", proposed: "qqq" });
    const b = reject({ id: "dec-b", type: "scope", timestamp: "2026-01-01T00:00:00.000Z", proposed: "qqq" });
    expect(similarRejects(d, [b, a], 10).map((p) => p.id)).toEqual(["dec-a", "dec-b"]);
    expect(similarRejects(d, [a, b], 10).map((p) => p.id)).toEqual(["dec-a", "dec-b"]);
  });

  it("caps at k (default 3)", () => {
    const pool = Array.from({ length: 5 }, (_, i) =>
      reject({ id: `r-${i}`, timestamp: `2026-01-0${i + 1}T00:00:00.000Z` }),
    );
    expect(similarRejects(d, pool)).toHaveLength(3);
    expect(similarRejects(d, pool, 1)).toHaveLength(1);
  });

  it("returns [] for an empty pool", () => {
    expect(similarRejects(d, [])).toEqual([]);
  });
});

describe("summarizeGoal", () => {
  it.each([["undefined", undefined], ["empty", ""], ["whitespace", "   "]])(
    "returns 'unknown goal' without calling the LLM when the prompt is %s",
    async (_label, prompt) => {
      const { llm, complete } = fakeLlm("should not be used");
      expect(await summarizeGoal(llm, prompt)).toBe("unknown goal");
      expect(complete).not.toHaveBeenCalled();
    },
  );

  it("sends only the first 1500 chars of the prompt", async () => {
    const { llm, complete } = fakeLlm("Ship the feature.");
    const prompt = "x".repeat(1499) + "y" + "TAILMARK" + "z".repeat(3000);
    expect(await summarizeGoal(llm, prompt)).toBe("Ship the feature.");
    const user = complete.mock.calls[0]![0].user;
    expect(user.length).toBeLessThanOrEqual(1500);
    expect(user).toBe(prompt.slice(0, 1500));
    expect(user).not.toContain("TAILMARK");
    expect(complete.mock.calls[0]![0].model).toBe(LOCAL_MODEL);
  });

  it("redacts the result and caps it at 200 chars", async () => {
    const reply = `Refactor the cache for dev@example.com using sk-abcdefgh12345678 ${"more words ".repeat(40)}`;
    const { llm } = fakeLlm(reply);
    const out = await summarizeGoal(llm, "Refactor the cache");
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out).not.toContain("dev@example.com");
    expect(out).not.toContain("sk-abcdefgh12345678");
    expect(out).toContain("[email]");
    expect(out).toContain("[key]");
  });

  it("falls back to a redacted prompt when the LLM throws", async () => {
    const { llm } = fakeLlm(async () => {
      throw new Error("upstream down");
    });
    expect(await summarizeGoal(llm, "Fix the login bug, contact dev@example.com please")).toBe(
      "Fix the login bug, contact [email] please",
    );
  });

  it("never throws: synchronous LLM throw, non-string reply, and empty reply all fall back", async () => {
    const sync = { complete: vi.fn(() => {
      throw new Error("sync boom");
    }) } as unknown as LlmClient;
    await expect(summarizeGoal(sync, "Add tests")).resolves.toBe("Add tests");

    const nonString = { complete: vi.fn(async () => undefined) } as unknown as LlmClient;
    await expect(summarizeGoal(nonString, "Add tests")).resolves.toBe("Add tests");

    const empty = fakeLlm("   ");
    await expect(summarizeGoal(empty.llm, "Add tests")).resolves.toBe("Add tests");
  });
});

describe("redirectionsFor", () => {
  it("keeps only non-placeholder actual rejects", () => {
    const earlier = [
      decision({ id: "acc", signal: "accept", chosen: "accepted-text" }),
      reject({ id: "real", chosen: "use postgres" }),
      reject({ id: "ph-interrupted", chosen: "interrupted" }),
      reject({ id: "ph-reject", chosen: "reject" }),
      reject({ id: "ph-no", chosen: "NO" }),
      reject({ id: "ph-newinstr", chosen: "  New Instruction  " }),
      reject({ id: "ph-undefined" }),
      decision({ id: "choice", signal: "answer", options: ["a", "b"], chosen: "choice-text" }),
    ];
    expect(redirectionsFor(earlier)).toEqual(["use postgres"]);
  });

  it("returns the last k, oldest first (default 3)", () => {
    const earlier = ["R1", "R2", "R3", "R4", "R5"].map((c) => reject({ id: c, chosen: `redirect ${c}` }));
    expect(redirectionsFor(earlier)).toEqual(["redirect R3", "redirect R4", "redirect R5"]);
    expect(redirectionsFor(earlier, 1)).toEqual(["redirect R5"]);
    expect(redirectionsFor(earlier, 0)).toEqual([]);
  });

  it("trims the chosen text", () => {
    expect(redirectionsFor([reject({ id: "x", chosen: "  use redis  " })])).toEqual(["use redis"]);
  });

  it("returns [] for no decisions", () => {
    expect(redirectionsFor([])).toEqual([]);
  });
});
