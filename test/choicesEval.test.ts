import { describe, expect, it } from "vitest";
import { passOf, verdictOf, type Row, type Verdict } from "../src/bench/choicesEval.js";

const row = (verdict: Verdict, adequate = true): Row => ({ label: "x", n: 40, redirects: 6, trained: 90, personify: {} as never, frontier: {} as never, baseRateBrier: 0.1, delta: 0, low: 0, high: 0, sessions: 5, adequate, beatsBaseRate: true, verdict });

describe("the pre-registered rules (CHOICES-REPORT.md)", () => {
  it("a row is judged only with enough data, then by whether the interval clears zero", () => {
    expect(verdictOf(false, -0.2, -0.1)).toBe("inconclusive");
    expect(verdictOf(true, -0.2, -0.01)).toBe("personify_better");
    expect(verdictOf(true, 0.01, 0.2)).toBe("frontier_better");
    expect(verdictOf(true, -0.1, 0.1)).toBe("tie");
    expect(verdictOf(true, null, null)).toBe("inconclusive");
  });
  it("PASS needs the overall row and two kinds, and no kind where the frontier is better", () => {
    expect(passOf([row("personify_better"), row("personify_better"), row("tie")], row("personify_better"))).toBe("PASS");
    expect(passOf([row("personify_better"), row("tie")], row("personify_better"))).toBe("INCONCLUSIVE");
    expect(passOf([row("personify_better"), row("personify_better"), row("frontier_better")], row("personify_better"))).toBe("FAIL");
    expect(passOf([row("personify_better"), row("personify_better")], row("frontier_better"))).toBe("FAIL");
  });
  it("is INCONCLUSIVE when nothing has enough data, and a thin kind can't fail it", () => {
    expect(passOf([row("inconclusive", false), row("inconclusive", false)], row("inconclusive", false))).toBe("INCONCLUSIVE");
    expect(passOf([row("frontier_better", false)], row("tie"))).toBe("INCONCLUSIVE");
  });
});
