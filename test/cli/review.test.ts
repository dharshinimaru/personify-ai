import { describe, expect, it } from "vitest";
import { scriptedPrompter } from "../../src/cli/io.js";
import { orderRules, pushbackPatterns, renderPushback, renderRules, reviewRules } from "../../src/cli/review.js";
import type { Decision, Rule } from "../../src/shared/schema.js";

const rule = (id: string, strength: Rule["strength"], text: string, seen = 1, repo?: string): Rule => ({
  id, text, strength, decisionType: "scope", scope: repo ? { kind: "repo", repo } : { kind: "global" },
  timesSeen: seen, lastSeen: "2026-01-01T00:00:00Z", sourceDecisionIds: [], confirmedByUser: false, active: true,
});

const rules = [
  rule("w", "weak", "weak one"),
  rule("s1", "strong", "strong low", 2),
  rule("r", "repo_specific", "repo one", 3, "app"),
  rule("s2", "strong", "strong high", 9),
];

const dec = (id: string, type: Decision["type"], proposed: string, chosen: string, signal: Decision["signal"] = "correction"): Decision => ({
  id, userId: "local", timestamp: "2026-01-01T00:00:00Z", source: "history", type, context: { stack: [], phase: "unknown" },
  options: [], proposed, chosen, signal, outcome: { status: "kept" },
});

describe("rule review", () => {
  it("groups STRONG / REPO-SPECIFIC / WEAK and numbers in display order", () => {
    expect(orderRules(rules).map((r) => r.id)).toEqual(["s2", "s1", "r", "w"]);
    const out = renderRules(rules).join("\n");
    expect(out.indexOf("STRONG")).toBeLessThan(out.indexOf("REPO-SPECIFIC"));
    expect(out.indexOf("REPO-SPECIFIC")).toBeLessThan(out.indexOf("WEAK"));
    expect(out).toContain("1. strong high");
    expect(out).toContain("repo: app");
  });

  it("Enter keeps all rules without confirming any", async () => {
    const out = await reviewRules(scriptedPrompter([""]), rules);
    expect(out).toHaveLength(4);
    expect(out.some((r) => r.confirmedByUser)).toBe(false);
  });

  it("confirms only the rule the user confirms; editing also confirms", async () => {
    const out = await reviewRules(scriptedPrompter(["c 1", "e 4", "reworded", ""]), rules);
    expect(out.filter((r) => r.confirmedByUser).map((r) => r.id).sort()).toEqual(["s2", "w"]);
  });

  it("labels a confirmed rule 'confirmed by you' and an edited one 'edited by you'", async () => {
    const io = scriptedPrompter(["c 1", "e 4", "reworded", "d 3", ""]);
    await reviewRules(io, rules);
    const out = io.out.join("\n");
    const after = out.slice(out.indexOf("Updated."));
    expect(after).toContain("strong high");
    expect(after).toMatch(/seen 9× · confirmed by you/);
    expect(after).toMatch(/seen 1× · edited by you/);
    expect(after).not.toMatch(/seen 9× · edited by you/);
  });

  it("after a confirm prints just 'Confirmed.' and re-prompts without reprinting the list", async () => {
    const io = scriptedPrompter(["c 1", ""]);
    await reviewRules(io, rules);
    const out = io.out.join("\n");
    expect(out.match(/STRONG/g)).toHaveLength(1);
    expect(out).toContain("Confirmed.");
  });

  it("deletes by displayed number", async () => {
    const out = await reviewRules(scriptedPrompter(["d 1", ""]), rules); // 1 = "strong high"
    expect(out.map((r) => r.id).sort()).toEqual(["r", "s1", "w"]);
  });

  it("edits text, redacting secrets", async () => {
    const out = await reviewRules(scriptedPrompter(["e 4", "never touch sk-abcdefghijklmnop1234 config", ""]), rules);
    const edited = out.find((r) => r.id === "w")!;
    expect(edited.text).toContain("never touch");
    expect(edited.text).not.toContain("sk-abcdefghijklmnop1234");
  });

  it("re-prompts on bad input and survives end-of-input", async () => {
    const io = scriptedPrompter(["d 99", "nonsense"]);
    const out = await reviewRules(io, rules);
    expect(out).toHaveLength(4);
    expect(io.out.join("\n")).toContain("Try `e 2`");
  });

  it("returns empty when everything is deleted", async () => {
    const out = await reviewRules(scriptedPrompter(["d 1"]), [rule("a", "weak", "x")]);
    expect(out).toEqual([]);
  });
});

describe("pushback patterns", () => {
  it("summarizes rejections by decision type and omits accepts", () => {
    const ds = [
      dec("1", "library_choice", "npm install lodash", "use the stdlib"),
      dec("2", "library_choice", "npm install moment", "use the stdlib"),
      dec("3", "scope", "refactor the whole module", "interrupted", "correction"),
      dec("4", "scope", "add tests", "accept", "accept"),
    ];
    const p = pushbackPatterns(ds);
    expect(p.total).toBe(3);
    expect(p.patterns[0]).toMatchObject({ type: "library_choice", count: 2 });
    const txt = renderPushback(p).join("\n");
    expect(txt).toContain("Things you've pushed back on before");
    expect(txt).toContain("lodash");
    expect(txt).not.toContain("add tests");
    expect(txt).not.toMatch(/accura|%/i);
  });

  it("says so when there is nothing", () => {
    expect(renderPushback(pushbackPatterns([])).join("\n")).toContain("Nothing yet");
  });
});
