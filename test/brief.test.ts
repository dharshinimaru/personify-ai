import { describe, expect, it } from "vitest";
import { DoneCheckDetector } from "../src/engine/doneCheck.js";
import { BRIEF_MAX_TOKENS, citedRuleIds, type LlmClient } from "../src/engine/llm.js";
import { ObjectionDetector } from "../src/engine/objection.js";
import type { Rule } from "../src/shared/schema.js";

const rule = (id: string, text: string): Rule => ({ id, text, decisionType: "scope", scope: { kind: "global" }, timesSeen: 2, strength: "strong", lastSeen: "", sourceDecisionIds: [], confirmedByUser: true, active: true });
const rules = [rule("a".repeat(40), "Keep changes small"), rule("b".repeat(40), "Ask before adding scope")];

describe("brief scoring (the live checks)", () => {
  it("maps rule numbers back to ids, and still accepts ids", () => {
    expect(citedRuleIds({ rules: [2, "1", 9, 0] }, rules)).toEqual([rules[1]!.id, rules[0]!.id]);
    expect(citedRuleIds({ ruleIds: [rules[0]!.id, "nope"] }, rules)).toEqual([rules[0]!.id]);
  });

  it("sends a short prompt with numbered rules and a token cap, and never the long ids", async () => {
    const calls: { user: string; maxTokens: number }[] = [];
    const llm: LlmClient = { complete: async (a) => (calls.push(a), '{"p_object":0.8,"rules":[2]}') };
    const context = { repo: "app", stack: [], phase: "unknown" as const };
    const o = await new ObjectionDetector(llm, { brief: true }).score({ type: "scope", context, options: [], proposed: "Edit: src/a.ts", goal: "g", redirections: [], recentActions: [] }, { rules, similarRejects: [] });
    const d = await new DoneCheckDetector(llm, { brief: true }).score({ goal: "g", redirections: [], agentSummary: "done", toolResults: [], context }, { rules });
    expect([o.ruleIds, d.ruleIds]).toEqual([[rules[1]!.id], [rules[1]!.id]]);
    for (const c of calls) {
      expect(c.maxTokens).toBe(BRIEF_MAX_TOKENS);
      expect(c.user).toContain("Rule 2: Ask before adding scope");
      expect(c.user).not.toContain("bbbb");
    }
  });
});
