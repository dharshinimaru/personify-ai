import { describe, expect, it } from "vitest";
import { fitHierLogistic, logit, predictLogistic, reviewerIntercept, sigmoid, type LogisticGroup } from "../../src/core/calibration/index.js";

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}
function normal(r: () => number) {
  return Math.sqrt(-2 * Math.log(Math.max(1e-12, r()))) * Math.cos(2 * Math.PI * r());
}

/** Reviewers whose true model is logit(p) = a·x + b + u, u ~ N(0, tau²); x is the LLM's logit. */
function simulate(G: number, per: number, a: number, b: number, tau: number, seed = 1): { groups: LogisticGroup[]; u: number[] } {
  const r = rng(seed);
  const groups: LogisticGroup[] = [];
  const us: number[] = [];
  for (let g = 0; g < G; g++) {
    const u = tau * normal(r);
    us.push(u);
    const x: number[] = [];
    const y: number[] = [];
    for (let i = 0; i < per; i++) {
      const xi = 2.5 + 1.2 * normal(r); // an overconfident LLM: mostly high P(approve)
      x.push(xi);
      y.push(r() < sigmoid(a * xi + b + u) ? 1 : 0);
    }
    groups.push({ x, y });
  }
  return { groups, u: us };
}

describe("hierarchical logistic (g)", () => {
  it("recovers the shared slope/intercept and the spread of the reviewer intercepts", () => {
    const { groups } = simulate(150, 60, 0.6, -0.5, 0.8);
    const fit = fitHierLogistic(groups);
    expect(fit.a).toBeGreaterThan(0.5);
    expect(fit.a).toBeLessThan(0.7);
    expect(fit.b).toBeGreaterThan(-0.8);
    expect(fit.b).toBeLessThan(-0.2);
    expect(Math.sqrt(fit.tau2)).toBeGreaterThan(0.6);
    expect(Math.sqrt(fit.tau2)).toBeLessThan(1.0);
    expect(fit.groups).toBe(150);
    expect(fit.n).toBe(9000);
  });

  it("learns no spread when reviewers are exchangeable (tau² small), so intercepts stay near 0", () => {
    const { groups } = simulate(120, 50, 0.6, -0.5, 0.0, 3);
    const fit = fitHierLogistic(groups);
    expect(Math.sqrt(fit.tau2)).toBeLessThan(0.3);
    const u = reviewerIntercept(fit, groups[0]!.x, groups[0]!.y);
    expect(Math.abs(u)).toBeLessThan(0.35);
  });

  it("partially pools: no outcomes → 0, few outcomes → shrunk, many outcomes → close to the reviewer's own intercept", () => {
    const { groups } = simulate(150, 60, 0.6, -0.5, 0.8, 5);
    const fit = fitHierLogistic(groups);
    // a held-out reviewer whose true intercept is +1.5
    const r = rng(11);
    const draw = (n: number) => {
      const x: number[] = [];
      const y: number[] = [];
      for (let i = 0; i < n; i++) {
        const xi = 2.5 + 1.2 * normal(r);
        x.push(xi);
        y.push(r() < sigmoid(0.6 * xi - 0.5 + 1.5) ? 1 : 0);
      }
      return { x, y };
    };
    const big = draw(400);
    expect(reviewerIntercept(fit, [], [])).toBe(0);
    const u5 = reviewerIntercept(fit, big.x.slice(0, 5), big.y.slice(0, 5));
    const u50 = reviewerIntercept(fit, big.x.slice(0, 50), big.y.slice(0, 50));
    const u400 = reviewerIntercept(fit, big.x, big.y);
    expect(Math.abs(u5)).toBeLessThan(Math.abs(u400));
    expect(u400).toBeGreaterThan(1.0);
    expect(u400).toBeLessThan(2.0);
    expect(u50).toBeGreaterThan(u5 - 0.5); // moves toward the truth as outcomes accrue
  });

  it("uses only the outcomes it is given (no look-ahead): the intercept is a function of the past window alone", () => {
    const { groups } = simulate(60, 40, 0.6, -0.5, 0.8, 7);
    const fit = fitHierLogistic(groups);
    const g = groups[0]!;
    const a = reviewerIntercept(fit, g.x.slice(0, 20), g.y.slice(0, 20));
    const b = reviewerIntercept(fit, g.x.slice(0, 20), g.y.slice(0, 20));
    expect(a).toBe(b);
    expect(reviewerIntercept(fit, g.x.slice(0, 20), g.y.slice(0, 20))).not.toBe(reviewerIntercept(fit, g.x.slice(0, 30), g.y.slice(0, 30)));
  });

  it("predictions are monotone in the LLM's probability and stay inside (0, 1) even for p = 0 or 1", () => {
    const { groups } = simulate(60, 40, 0.6, -0.5, 0.8, 9);
    const fit = fitHierLogistic(groups);
    const ps = [0, 0.1, 0.5, 0.9, 1].map((p) => predictLogistic(fit, 0.3, p));
    for (let i = 1; i < ps.length; i++) expect(ps[i]!).toBeGreaterThanOrEqual(ps[i - 1]!);
    for (const p of ps) {
      expect(p).toBeGreaterThan(0);
      expect(p).toBeLessThan(1);
    }
    expect(logit(0)).toBeCloseTo(logit(0.01));
    expect(logit(1)).toBeCloseTo(logit(0.99));
  });

  it("is stable on degenerate data: all-approve and empty inputs", () => {
    const allYes: LogisticGroup[] = Array.from({ length: 30 }, () => ({ x: Array.from({ length: 20 }, () => 2), y: Array.from({ length: 20 }, () => 1) }));
    const fit = fitHierLogistic(allYes);
    for (const v of [fit.a, fit.b, fit.tau2]) expect(Number.isFinite(v)).toBe(true);
    expect(predictLogistic(fit, 0, 0.9)).toBeGreaterThan(0.9);
    const empty = fitHierLogistic([]);
    expect(empty).toMatchObject({ a: 1, b: 0, groups: 0, n: 0 });
  });
});
