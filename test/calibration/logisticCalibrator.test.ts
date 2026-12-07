import { describe, expect, it } from "vitest";
import type { CalibrationKey } from "../../src/shared/decision.js";
import { LogisticCalibrator } from "../../src/core/calibration/index.js";

const key = (user: string, question_type: CalibrationKey["question_type"] = "noul", domain = "code_review"): CalibrationKey => ({ user, domain, question_type });
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}
const val = async (c: LogisticCalibrator, k: CalibrationKey, p: number) => ((await c.calibrate(k, { type: "noul", p })).answer as { value: number }).value;

/** A model that says 0.9 while the truth is 60%, spread over many users. */
async function overconfident(c: LogisticCalibrator, users = 10, per = 20, seed = 1) {
  const r = rng(seed);
  for (let u = 0; u < users; u++) for (let i = 0; i < per; i++) await c.observe(key(`u${u}`), { type: "noul", p: 0.9 }, r() < 0.6);
}

describe("LogisticCalibrator (production: the pooled logistic map)", () => {
  it("is the identity until a pool has enough outcomes and enough distinct users", async () => {
    const c = new LogisticCalibrator({ autoRefitEvery: 0 });
    expect(await val(c, key("a"), 0.8)).toBeCloseTo(0.8);
    for (let i = 0; i < 100; i++) await c.observe(key("solo"), { type: "noul", p: 0.9 }, false); // one user, plenty of outcomes
    await c.refitPriors();
    expect(await val(c, key("solo"), 0.9)).toBeCloseTo(0.9); // still identity: a single user can't define the shared map
    expect(c.exportPooled("code_review", "noul")).toBeNull();
  });

  it("corrects a systematic overconfidence once the pool is fit, for users it has never seen", async () => {
    const c = new LogisticCalibrator({ autoRefitEvery: 0 });
    await overconfident(c);
    expect(await val(c, key("newcomer"), 0.9)).toBeCloseTo(0.9); // nothing fit until refit
    await c.refitPriors();
    const v = await val(c, key("newcomer"), 0.9);
    expect(v).toBeGreaterThan(0.5);
    expect(v).toBeLessThan(0.7);
  });

  it("learns from every outcome at pool level: refits automatically every autoRefitEvery outcomes", async () => {
    const c = new LogisticCalibrator({ autoRefitEvery: 25 });
    await overconfident(c, 10, 20); // 200 outcomes, no explicit refit
    const v = await val(c, key("newcomer"), 0.9);
    expect(v).toBeLessThan(0.75);
    expect(c.exportPooled("code_review", "noul")!.n).toBeGreaterThanOrEqual(175);
  });

  it("is one shared map: no per-user layer, so a user's own outcomes only matter through the pool", async () => {
    const c = new LogisticCalibrator({ autoRefitEvery: 0 });
    await overconfident(c);
    await c.refitPriors();
    const before = await val(c, key("u3"), 0.9);
    const other = await val(c, key("u7"), 0.9);
    expect(before).toBeCloseTo(other, 12);
    for (let i = 0; i < 10; i++) await c.observe(key("u3"), { type: "noul", p: 0.9 }, false); // u3 starts always failing
    expect(await val(c, key("u3"), 0.9)).toBeCloseTo(before, 12); // unchanged until the next pooled refit
    expect(await val(c, key("u3"), 0.9)).toBeCloseTo(await val(c, key("u7"), 0.9), 12);
  });

  it("separates domains and question types", async () => {
    const c = new LogisticCalibrator({ autoRefitEvery: 0 });
    await overconfident(c);
    await c.refitPriors();
    expect(await val(c, key("u0", "noul", "payments"), 0.9)).toBeCloseTo(0.9); // another domain: nothing learned
  });

  it("is monotone in the model's confidence, stays in [0, 1], and never inverts order (a ≥ 0)", async () => {
    const c = new LogisticCalibrator({ autoRefitEvery: 0 });
    const r = rng(5);
    // outcomes independent of the model's confidence: an uninformative model
    for (let u = 0; u < 8; u++) for (let i = 0; i < 30; i++) await c.observe(key(`u${u}`), { type: "noul", p: 0.5 + 0.49 * (r() - 0.5) * 2 }, r() < 0.7);
    await c.refitPriors();
    expect(c.exportPooled("code_review", "noul")!.a).toBeGreaterThanOrEqual(0);
    const ps = [0, 0.1, 0.3, 0.5, 0.7, 0.9, 1];
    const out = [];
    for (const p of ps) out.push(await val(c, key("x"), p));
    for (let i = 1; i < out.length; i++) expect(out[i]!).toBeGreaterThanOrEqual(out[i - 1]!);
    for (const v of out) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
    expect(out[out.length - 1]! - out[0]!).toBeLessThan(0.3); // flattened toward the true 70%
  });

  it("choice: calibrates top-1 and rescales the rest so the distribution still sums to 1", async () => {
    const c = new LogisticCalibrator({ autoRefitEvery: 0 });
    const k = (u: string) => key(u, "choice");
    const raw = { type: "choice" as const, distribution: { a: 0.8, b: 0.15, c: 0.05 } };
    for (let u = 0; u < 6; u++) for (let i = 0; i < 12; i++) await c.observe(k(`u${u}`), raw, i % 2 === 0 ? "a" : "b"); // top-1 right half the time
    await c.refitPriors();
    const ans = (await c.calibrate(k("new"), raw)).answer as { value: string; distribution: Record<string, number>; confidence: number };
    expect(ans.value).toBe("a");
    expect(ans.confidence).toBeLessThan(0.8);
    expect(Object.values(ans.distribution).reduce((s, x) => s + x, 0)).toBeCloseTo(1);
    expect(ans.distribution.b! / ans.distribution.c!).toBeCloseTo(3);
  });

  it("score: returns a numeric value and a distribution that sums to 1", async () => {
    const c = new LogisticCalibrator();
    const raw = { type: "score" as const, distribution: { "1": 0.1, "2": 0.1, "3": 0.2, "4": 0.5, "5": 0.1 } };
    await c.observe(key("u", "score"), raw, 4);
    const ans = (await c.calibrate(key("u", "score"), raw)).answer as { value: number; distribution: Record<string, number> };
    expect(ans.value).toBe(4);
    expect(Object.values(ans.distribution).reduce((s, x) => s + x, 0)).toBeCloseTo(1);
  });

  it("reports prequential per-user ECE/Brier that improve on raw for a miscalibrated pool", async () => {
    const c = new LogisticCalibrator({ autoRefitEvery: 10 });
    await overconfident(c, 12, 40);
    const rep = c.report(key("u11")); // observed last, after the pool was fit; u0 came first, before any pool existed
    expect(rep.n).toBe(40);
    expect(rep.rawBrier!).toBeGreaterThan(rep.brier!);
    expect(c.report(key("nobody")).ece).toBeNull();
    const params = c.params(key("u11"));
    expect(params.n_outcomes).toBe(40);
    for (let i = 1; i < params.knots.length; i++) expect(params.knots[i]!.calibrated).toBeGreaterThanOrEqual(params.knots[i - 1]!.calibrated);
    expect(params.version).toMatch(/^logistic-v1:g\d+$/);
  });

  it("export/import carries the fitted map across a cold start, and rejects an invalid one", async () => {
    const a = new LogisticCalibrator({ autoRefitEvery: 0 });
    await overconfident(a);
    await a.refitPriors();
    const map = a.exportPooled("code_review", "noul")!;
    const b = new LogisticCalibrator();
    b.importPooled("code_review", "noul", JSON.parse(JSON.stringify(map)));
    expect(await val(b, key("fresh"), 0.9)).toBeCloseTo(await val(a, key("fresh"), 0.9), 12);
    expect(() => b.importPooled("code_review", "noul", { ...map, a: -1 })).toThrow();
    expect(() => b.importPooled("code_review", "noul", { ...map, b: NaN })).toThrow();
  });
});
