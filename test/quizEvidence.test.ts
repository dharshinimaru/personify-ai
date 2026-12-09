import { describe, expect, it } from "vitest";
import { evidenceFrom, mayActOnWork, workPrior } from "../src/engine/behaviour/work.js";
import type { ExtraLabel } from "../src/engine/behaviour/workTypes.js";
import { buildModel, evidenceCount, predict } from "../src/v3/model.js";
import type { V3Record } from "../src/v3/record.js";

const rec = (i: number, source: V3Record["source"], choice: "proceed" | "check", context = "ran: npm install left-pad"): V3Record => ({
  id: `${source}${i}`, kind: "dependency", ts: `2026-11-${String(10 + i)}T00:00:00Z`, context, features: {}, options: ["proceed", "check"], choice, source, weight: 1,
});
const quiz = [1, 2, 3, 4, 5].map((i) => rec(i, "quiz", "check"));
const real = [rec(6, "history", "check"), rec(7, "history", "proceed"), rec(8, "history", "proceed")];
const s = { kind: "dependency" as const, context: "ran: npm install left-pad", ts: "2026-12-01T00:00:00Z" };

describe("quiz answers in the evidence that is quoted", () => {
  it("train the model but are not counted in 'pushed back N of M'", () => {
    const without = predict(buildModel(real), s);
    const withQuiz = predict(buildModel([...quiz, ...real]), s);
    expect(evidenceCount(withQuiz)).toBe("1 of 3");
    expect(withQuiz.prior).toMatchObject({ level: "exact", kindN: 3, kindCheck: 1, exactN: 3 });
    expect(withQuiz.prior.p).toBeGreaterThan(without.prior.p);
  });

  it("alone leave nothing to quote", () => {
    const p = predict(buildModel(quiz), s);
    expect(p.prior).toMatchObject({ level: "similar", kindN: 0, kindCheck: 0, exactN: 0 });
    expect(p.pCheck).toBeGreaterThan(0.5);
  });

  it("move the work check's estimate without being quoted or enough to send work back", () => {
    const label = (i: number): ExtraLabel => ({ id: `q${i}`, source: "quiz", ts: "2026-11-01T00:00:00Z", kind: "work", subject: "x", yes: true, files: ["src/api/a.ts"] });
    const prior = workPrior({ files: ["src/api/b.ts"] }, undefined, evidenceFrom([], [1, 2, 3, 4, 5, 6, 7, 8].map(label)));
    expect(prior.worst).toBeUndefined();
    expect(prior.p).toBeGreaterThan(0.5);
    expect(mayActOnWork(prior)).toBe(false);
  });
});
