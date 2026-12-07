import { afterEach, describe, expect, it } from "vitest";
import { confirmRule, listRulesLines, matchRules } from "../../src/cli/rulesCmd.js";
import { openStore } from "../../src/daemon/store.js";
import type { Rule } from "../../src/shared/schema.js";
import { tempHome } from "./helpers.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

const rule = (id: string, over: Partial<Rule> = {}): Rule => ({
  id, text: `rule ${id}`, decisionType: "scope", scope: { kind: "global" }, timesSeen: 2, strength: "weak",
  lastSeen: "2026-01-01T00:00:00Z", sourceDecisionIds: [], confirmedByUser: false, active: true, ...over,
});

function seed(): void {
  const s = openStore(t.env.dbPath);
  s.upsertRule(rule("aaaa1111", { strength: "strong" }));
  s.upsertRule(rule("aaaa2222", { scope: { kind: "repo", repo: "app" }, strength: "repo_specific", active: false }));
  s.upsertRule(rule("bbbb3333"));
  s.close();
}

describe("personify rules", () => {
  it("says so when nothing is set up, without creating a database", () => {
    t = tempHome();
    expect(listRulesLines(t.env).join("\n")).toContain("Nothing learned yet");
  });

  it("lists id, strength, scope, active and confirmed", () => {
    t = tempHome();
    seed();
    const out = listRulesLines(t.env).join("\n");
    expect(out).toMatch(/aaaa1111\s+strong\s+all repos\s+yes\s+no/);
    expect(out).toMatch(/aaaa2222\s+repo-specific\s+repo: app\s+no\s+no/);
    expect(out).toContain("rule bbbb3333");
  });

  it("flags stored rules that grant permission", () => {
    t = tempHome();
    const s = openStore(t.env.dbPath);
    s.upsertRule(rule("cccc1111", { text: "Proceed without asking", confirmedByUser: true }));
    s.upsertRule(rule("dddd2222", { text: "Ask before deleting files" }));
    s.close();
    const lines = listRulesLines(t.env);
    expect(lines.find((l) => l.includes("cccc1111"))).toContain("GRANTS PERMISSION");
    expect(lines.find((l) => l.includes("dddd2222"))).not.toContain("GRANTS PERMISSION");
    expect(lines.join("\n")).toMatch(/1 rule grants permission/);
  });

  it("confirm sets confirmedByUser on exactly one rule, by id or unique prefix", () => {
    t = tempHome();
    seed();
    expect(confirmRule(t.env, "bbbb").ok).toBe(true);
    const s = openStore(t.env.dbPath);
    expect(s.listRules().filter((r) => r.confirmedByUser).map((r) => r.id)).toEqual(["bbbb3333"]);
    expect(s.listRules().find((r) => r.id === "bbbb3333")).toMatchObject({ text: "rule bbbb3333", active: true });
    s.close();
    expect(confirmRule(t.env, "bbbb3333").lines.join()).toContain("Already confirmed");
  });

  it("refuses ambiguous, unknown, short, or missing ids and changes nothing", () => {
    t = tempHome();
    seed();
    expect(confirmRule(t.env, "aaaa").ok).toBe(false);
    expect(confirmRule(t.env, "zzzz").ok).toBe(false);
    expect(confirmRule(t.env, "aa").ok).toBe(false);
    expect(confirmRule(t.env, "").ok).toBe(false);
    const s = openStore(t.env.dbPath);
    expect(s.listRules().some((r) => r.confirmedByUser)).toBe(false);
    s.close();
  });

  it("matchRules needs 4+ chars for a prefix", () => {
    expect(matchRules([rule("abcdef")], "abc")).toEqual([]);
    expect(matchRules([rule("abcdef")], "abcd")).toHaveLength(1);
  });
});
