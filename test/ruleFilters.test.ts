import { describe, expect, it } from "vitest";
import type { Decision, DecisionType, Rule, Signal } from "../src/shared/schema.js";
import { MAX_RULES, extractRules, finalizeRules, grantsPermission, isEmptyCondition, leaksInternalField, otherReposNamed, ruleQualityProblem } from "../src/engine/rules.js";
import type { LlmClient } from "../src/engine/llm.js";
import { rule } from "./helpers/engineFixtures.js";

const dec = (id: string, signal: Signal | undefined, repo = "alpha", type: DecisionType = "library_choice"): Decision => ({
  id,
  userId: "u",
  timestamp: "2026-01-15T09:00:00.000Z",
  source: "history",
  type,
  context: { repo, stack: [], phase: "unknown" },
  options: ["a", "b"],
  chosen: "a",
  ...(signal ? { signal } : {}),
  outcome: { status: "kept" },
});
/** Replies to every batch, or only to the global ("across all repos") or repo batches. */
const recording = (reply: unknown, only?: "global" | "repo") => {
  const prompts: string[] = [];
  const llm: LlmClient = {
    complete: async ({ user }) => {
      prompts.push(user);
      const isGlobal = user.includes("across all repos");
      if ((only === "global" && !isGlobal) || (only === "repo" && isGlobal)) return "[]";
      return JSON.stringify(reply);
    },
  };
  return { llm, prompts };
};
const pair = (signal: Signal = "correction") => [dec("d1", signal), dec("d2", signal)];

describe("approvals never feed rules", () => {
  it("makes no model call and yields no rules when every decision is an accept", async () => {
    const { llm, prompts } = recording([{ text: "Keep changes small", strength: "strong", sourceIndexes: [0, 1] }]);
    const out = await extractRules([dec("a1", "accept"), dec("a2", "accept"), dec("a3", "accept")], llm);
    expect(out).toEqual([]);
    expect(prompts).toHaveLength(0);
  });
  it("never shows accept decisions to the model", async () => {
    const { llm, prompts } = recording([]);
    await extractRules([dec("c1", "correction"), dec("c2", "revert"), dec("a1", "accept"), dec("a2", "accept")], llm);
    expect(prompts.length).toBeGreaterThan(0);
    for (const p of prompts) {
      expect(p).not.toContain('"signal":"accept"');
      expect(p).toContain('"signal":"correction"');
    }
  });
  it("keeps corrections, reverts, interrupts (corrections) and answers", async () => {
    for (const s of ["correction", "revert", "answer"] as const) {
      const { llm } = recording([{ text: "Keep changes small", strength: "weak", sourceIndexes: [0, 1] }]);
      expect((await extractRules(pair(s), llm)).map((r) => r.text)).toContain("Keep changes small");
    }
  });
  it("accepted destructive decisions do not produce the ask-first fallback", async () => {
    const { llm } = recording([]);
    const ds = [1, 2, 3].map((i) => dec(`x${i}`, "accept", "alpha", "destructive"));
    expect(await extractRules(ds, llm)).toEqual([]);
  });
});

describe("rules never grant permission", () => {
  const grants = [
    "Proceed without asking",
    "Go ahead and run the tests",
    "Auto-approve dependency updates",
    "Accept cleanup of unused files",
    "Allow force push to feature branches",
    "Execute migrations automatically",
    "Don't ask before adding tests",
    "Never ask before refactoring",
    "Add logging without asking",
    "No need to confirm small edits",
    "Just run the formatter",
  ];
  const safe = [
    "Ask before adding dependencies",
    "Never force push without asking",
    "Confirm before deleting files",
    "Don't proceed with refactors unasked",
    "Do not allow new dependencies",
    "Prefer the stdlib over new packages",
    "Keep changes small",
    "No new dependencies without asking",
    "Avoid executing migrations without approval",
  ];
  it.each(grants)("grants: %s", (t) => expect(grantsPermission(t)).toBe(true));
  it.each(safe)("safe: %s", (t) => expect(grantsPermission(t)).toBe(false));

  it("extractRules drops granting rules, including a granting condition", async () => {
    const { llm } = recording([
      { text: "Auto-approve dependency updates", strength: "weak", sourceIndexes: [0, 1] },
      { text: "Prefer small PRs", conditions: ["allowed for trivial fixes"], strength: "weak", sourceIndexes: [0, 1] },
      { text: "Ask before adding dependencies", conditions: ["unless it is a dev tool"], strength: "weak", sourceIndexes: [0, 1] },
    ], "global");
    const texts = (await extractRules(pair(), llm)).map((r) => r.text);
    expect(texts).toEqual(["Ask before adding dependencies"]);
  });
  it("ruleQualityProblem reports it", () => {
    const base = { strength: "weak" as const, scope: { kind: "global" as const }, decisionType: "scope" as const, sources: [] };
    expect(ruleQualityProblem({ ...base, text: "Proceed without asking" }, new Set())).toBe("grants permission");
  });
});

describe("leaked-field filter covers every displayed field", () => {
  it("flags text, conditions and a repo scope note", () => {
    expect(leaksInternalField({ text: "signal: answer" })).toBe(true);
    expect(leaksInternalField({ text: "Prefer vitest", conditions: ["repo=foo"] })).toBe(true);
    expect(leaksInternalField({ text: "Prefer vitest", conditions: ["when signal accept"] })).toBe(true);
    expect(leaksInternalField({ text: "Prefer vitest", scope: { kind: "repo", repo: "stack: x" } })).toBe(true);
    expect(leaksInternalField({ text: "Prefer vitest", conditions: ["for new test files"], scope: { kind: "repo", repo: "alpha" } })).toBe(false);
  });
  it("extractRules drops a rule whose condition leaks", async () => {
    const { llm } = recording([
      { text: "Prefer vitest", conditions: ["type: library_choice"], strength: "weak", sourceIndexes: [0, 1] },
      { text: "Prefer small PRs", conditions: ["for new features"], strength: "weak", sourceIndexes: [0, 1] },
    ], "global");
    expect((await extractRules(pair(), llm)).map((r) => r.text)).toEqual(["Prefer small PRs"]);
  });
});

describe("repo-specific rules must name a scanned repo exactly", () => {
  const ds = [dec("a1", "correction", "alpha"), dec("a2", "correction", "alpha")];
  it("drops a repo rule whose declared repo is not the scanned one", async () => {
    const { llm } = recording([
      { text: "Use pnpm here", scope: "repo", repo: "Alpha", strength: "weak", sourceIndexes: [0, 1] },
      { text: "Use yarn here", scope: "repo", repo: "beta", strength: "weak", sourceIndexes: [0, 1] },
      { text: "Use npm here", scope: "repo", repo: "alpha", strength: "weak", sourceIndexes: [0, 1] },
    ], "repo");
    const texts = (await extractRules(ds, llm)).filter((r) => r.scope.kind === "repo").map((r) => r.text);
    expect(texts).toEqual(["Use npm here"]);
  });
  it("drops a repo-specific rule from the global batch (it names no repo)", async () => {
    const { llm } = recording([{ text: "Use pnpm", scope: "repo", strength: "weak", sourceIndexes: [0, 1] }], "global");
    expect(await extractRules(ds, llm)).toEqual([]);
  });
  it("ruleQualityProblem rejects repos outside the scanned set", () => {
    const sources = [dec("a1", "correction", "gamma"), dec("a2", "correction", "gamma")];
    const r = { text: "Use pnpm", strength: "repo_specific" as const, scope: { kind: "repo" as const, repo: "gamma" }, decisionType: "library_choice" as const, sources };
    expect(ruleQualityProblem(r, new Set(["alpha"]))).toBe("repo not in the scanned set");
    expect(ruleQualityProblem(r, new Set(["gamma"]))).toBeUndefined();
  });
});

describe("finalizeRules: dedupe, hide weak-once, rank, cap", () => {
  const r = (id: string, text: string, extra: Partial<Rule> = {}): Rule => rule(id, { text, ...extra });
  it("hides weak rules seen once but keeps a strong or repeated weak one", () => {
    const out = finalizeRules([
      r("1", "Keep PRs small", { strength: "weak", timesSeen: 1 }),
      r("2", "Prefer vitest", { strength: "weak", timesSeen: 2 }),
      r("3", "Write tests first", { strength: "strong", timesSeen: 1 }),
    ]);
    expect(out.map((x) => x.id).sort()).toEqual(["2", "3"]);
  });
  it("collapses near-identical rules into the most-seen one", () => {
    const out = finalizeRules([
      r("1", "Ask before deleting files", { timesSeen: 3 }),
      r("2", "Confirm before deleting files.", { timesSeen: 5 }),
      r("3", "Ask before removing the files", { timesSeen: 2 }),
      r("4", "Prefer vitest", { timesSeen: 2 }),
    ]);
    expect(out.map((x) => x.id)).toEqual(["2", "4"]);
  });
  it("drops a repo rule that restates a global rule, but not one in another repo's scope", () => {
    const out = finalizeRules([
      r("g", "Prefer the stdlib over new dependencies", { timesSeen: 4 }),
      r("a", "Prefer the stdlib over new dependencies", { timesSeen: 3, scope: { kind: "repo", repo: "alpha" } }),
      r("b", "Use pnpm", { timesSeen: 3, scope: { kind: "repo", repo: "alpha" } }),
      r("c", "Use pnpm", { timesSeen: 2, scope: { kind: "repo", repo: "beta" } }),
    ]);
    expect(out.map((x) => x.id).sort()).toEqual(["b", "c", "g"]);
  });
  it("ranks by times seen and caps at 15", () => {
    const many = Array.from({ length: 30 }, (_, i) => r(`r${i}`, `Distinct preference number ${String.fromCharCode(97 + (i % 26))}${i} widget${"x".repeat(i)}`, { timesSeen: 2 + i }));
    const out = finalizeRules(many);
    expect(out).toHaveLength(MAX_RULES);
    expect(MAX_RULES).toBe(15);
    expect(out.map((x) => x.timesSeen)).toEqual([...out.map((x) => x.timesSeen)].sort((a, b) => b - a));
    expect(out[0]!.timesSeen).toBe(31);
  });
});

describe("empty conditions are dropped, the rule stays", () => {
  it.each(["[token]", "[redacted]", "[token] [token]", "sample_repos_project_references", "destructive_action"])("empty: %s", (c) => expect(isEmptyCondition(c)).toBe(true));
  it.each(["destructive action", "python", "for new test files", "all", "scope selection"])("kept: %s", (c) => expect(isEmptyCondition(c)).toBe(false));
  it("extractRules strips them from the rule's conditions", async () => {
    const { llm } = recording([{ text: "Prefer small PRs", conditions: ["[token]", "sample_repos_project_references", "for new features"], strength: "weak", sourceIndexes: [0, 1] }], "global");
    const [r] = await extractRules(pair(), llm);
    expect(r!.text).toBe("Prefer small PRs");
    expect(r!.conditions).toEqual(["for new features"]);
  });
  it("omits conditions entirely when none survive", async () => {
    const { llm } = recording([{ text: "Prefer small PRs", conditions: ["[token]"], strength: "weak", sourceIndexes: [0, 1] }], "global");
    const [r] = await extractRules(pair(), llm);
    expect(r!.conditions).toBeUndefined();
  });
});

describe("repo rules are checked against the repos included in the scan", () => {
  const ds = [
    dec("o1", "correction", "third-project"), dec("o2", "correction", "third-project"),
    dec("l1", "correction", "SampleRepo"), dec("l2", "correction", "SampleRepo"),
  ];
  const reply = [{ text: "Ask before deleting files", strength: "weak", sourceIndexes: [0, 1] }];
  it("makes no repo rule for a repo that was not included", async () => {
    const { llm } = recording(reply, "repo");
    const out = await extractRules(ds, llm, { scannedRepos: ["SampleRepo"] });
    expect(out.map((r) => r.scope)).toEqual([{ kind: "repo", repo: "SampleRepo" }]);
    expect(out.every((r) => r.sourceDecisionIds.every((id) => id.startsWith("l")))).toBe(true);
  });
  it("matches included repos exactly (case-sensitive)", async () => {
    const { llm } = recording(reply, "repo");
    expect(await extractRules(ds, llm, { scannedRepos: ["samplerepo"] })).toEqual([]);
  });
});

describe("a repo tag comes from the source decisions and their content", () => {
  const twin = (id: string, proposed: string): Decision => ({ ...dec(id, "correction", "DemoApp"), proposed, chosen: "interrupted" });
  const scanned = ["DemoApp", "SampleRepo"];
  it("otherReposNamed finds a repo named in prose, in any spelling", () => {
    const set = new Set(scanned);
    expect(otherReposNamed("said: Sample Repo uses the Hosted-DB project", "DemoApp", set)).toEqual(["SampleRepo"]);
    expect(otherReposNamed("sample_repos_project_references", "DemoApp", set)).toEqual(["SampleRepo"]);
    expect(otherReposNamed("SampleRepo build", "SampleRepo", set)).toEqual([]);
    expect(otherReposNamed("Ask before cleaning files", "DemoApp", new Set(["DemoApp", "clean", "web", "crypto"]))).toEqual([]);
  });
  it("a DemoApp decision whose text is about SampleRepo does not make a DemoApp rule", async () => {
    const ds = [twin("t1", "said: Sample Repo uses the Hosted-DB project demo_game"), twin("t2", "Bash")];
    const { llm, prompts } = recording([{ text: "Pause on incorrect project references", strength: "weak", sourceIndexes: [0, 1] }], "repo");
    const out = await extractRules(ds, llm, { scannedRepos: scanned });
    expect(out).toEqual([]);
    expect(prompts.filter((p) => p.includes("repo-specific"))).toHaveLength(0); // the DemoApp cluster fell below the minimum, so it was never sent
  });
  it("drops a repo rule whose own text names another scanned repo", async () => {
    const ds = [twin("t1", "Bash"), twin("t2", "Read")];
    const { llm } = recording([
      { text: "Match what SampleRepo does", strength: "weak", sourceIndexes: [0, 1] },
      { text: "Ask before deleting files", strength: "weak", sourceIndexes: [0, 1] },
    ], "repo");
    const out = await extractRules(ds, llm, { scannedRepos: scanned });
    expect(out.map((r) => r.text)).toEqual(["Ask before deleting files"]);
    expect(out[0]!.scope).toEqual({ kind: "repo", repo: "DemoApp" });
  });
  it("a repo rule never cites decisions from another repo, whatever the model says", async () => {
    const ds = [twin("t1", "Bash"), twin("t2", "Read"), dec("l1", "correction", "SampleRepo"), dec("l2", "correction", "SampleRepo")];
    const { llm } = recording([{ text: "Ask before deleting files", scope: "repo", repo: "DemoApp", strength: "weak", sourceIndexes: [0, 1, 2, 3] }], "repo");
    for (const r of await extractRules(ds, llm, { scannedRepos: scanned })) {
      const repos = new Set(r.sourceDecisionIds.map((id) => ds.find((d) => d.id === id)!.context.repo));
      expect(repos.size).toBe(1);
      expect(r.scope).toEqual({ kind: "repo", repo: [...repos][0] });
    }
  });
});
