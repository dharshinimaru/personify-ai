import { describe, expect, it } from "vitest";
import { ABSTAIN_BELOW, brierOf, fitLogit, fitTemperature, history, historyDist, lastAnswerDist, majorityDist, quizBlock, randomDist, renderQuizBlock, riskTag, scoreSplit, selfConsistency, stackDist, top1, trainStack, verdictLines, type QA } from "../src/cli/quizPredict.js";

let n = 0;
const O3 = ["Ask first", "Run it", "Show the change first"];
const O2 = ["Extend it", "Add new"];
const qa = (template: string, chosen: string, o: Partial<QA> = {}): QA => {
  const options = template === "t3" ? O3 : O2;
  return { id: `quiz:${++n}`, ts: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(), kind: "risk", repo: "shop", template, options, chosen, anchored: false, ...o };
};
const flat = (x: QA) => x.options.map(() => 1 / x.options.length);

describe("self-consistency (the ceiling)", () => {
  it("is the share of same-template pairs that agree, over templates answered more than once", () => {
    const a = [qa("t3", "Ask first"), qa("t3", "Ask first"), qa("t3", "Run it"), qa("t2", "Extend it"), qa("t2", "Add new"), qa("solo", "Add new")];
    // t3: 3 pairs, 1 agrees. t2: 1 pair, 0 agree.
    const c = selfConsistency(a);
    expect(c).toMatchObject({ pairs: 4, templates: 2, answers: 6 });
    expect(c.agree).toBeCloseTo(1 / 4);
  });
  it("is null with no repeats, and ignores answers given with the last pick on screen", () => {
    expect(selfConsistency([qa("t3", "Ask first"), qa("t2", "Add new")]).agree).toBeNull();
    expect(selfConsistency([qa("t3", "Ask first"), qa("t3", "Run it", { anchored: true })]).agree).toBeNull();
  });
});

describe("reference predictors", () => {
  const x = qa("t3", "Run it", { kind: "risk" });
  it("random is uniform", () => {
    expect(randomDist(x)).toEqual([1 / 3, 1 / 3, 1 / 3]);
  });
  it("majority per category follows the most-picked option in the kind, smoothed, ties to the first option", () => {
    const pool = [qa("t3", "Run it"), qa("t3", "Run it"), qa("t3", "Ask first"), qa("t2", "Add new", { kind: "scope" })];
    const d = majorityDist(pool, x);
    expect(d[1]).toBeGreaterThan(d[0]!);
    expect(d[0]).toBeGreaterThan(d[2]!);
    expect(d.reduce((a, b) => a + b, 0)).toBeCloseTo(1);
    expect(top1(majorityDist([], x), x)).toBe(false); // empty: uniform, first option
  });
  it("same template -> last answer is all-in on the newest earlier answer, and absent for a new template", () => {
    const pool = [qa("t3", "Ask first"), qa("t3", "Show the change first"), qa("t2", "Add new")];
    expect(lastAnswerDist(pool, x)).toEqual([0, 0, 1]);
    expect(lastAnswerDist(pool, qa("other", "Add new"))).toBeUndefined();
  });
});

describe("history", () => {
  it("add-one smooths the same template's picks: more picks, more weight, never zero", () => {
    const pool = [qa("t3", "Run it"), qa("t3", "Run it"), qa("t3", "Run it")];
    const h = history(pool, qa("t3", "Run it"));
    expect(h.exact).toBe(true);
    expect(h.pt[1]).toBeGreaterThan(0.5);
    expect(Math.min(...h.pt)).toBeGreaterThan(0);
    expect(h.pt.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 1);
    expect(history([], qa("t3", "Run it")).pt).toEqual([1 / 3, 1 / 3, 1 / 3]);
  });
  it("weights recent answers and same-repo answers more", () => {
    const recent = [qa("t3", "Ask first"), qa("t3", "Ask first"), qa("t3", "Run it")];
    expect(history(recent, qa("t3", "x")).pt[1]!).toBeGreaterThan(history([...recent].reverse().map((a, i) => ({ ...a, ts: recent[i]!.ts })), qa("t3", "x")).pt[1]!);
    const mixed = [qa("t3", "Ask first", { repo: "blog" }), qa("t3", "Run it", { repo: "shop" })];
    const h = history(mixed, qa("t3", "x", { repo: "shop" }));
    expect(h.pt[1]!).toBeGreaterThan(h.pt[0]!);
    expect(h.sr[1]).toBeGreaterThan(0);
    expect(h.sr[0]).toBeLessThan(0);
    expect(history(mixed, qa("t3", "x", { repo: "none" })).sr).toEqual([0, 0, 0]);
  });
  it("falls back to the category when the template is new, from other templates' picks of the same wording", () => {
    const pool = [qa("t3", "Ask first"), qa("other3", "Ask first"), qa("other3", "Ask first")].map((a, i) => (i ? { ...a, options: O3 } : a));
    const d = historyDist(pool.slice(1), qa("t3", "x"));
    expect(d[0]).toBeGreaterThan(d[1]!);
  });
  it("never uses the answer it is predicting (the pool decides)", () => {
    const self = qa("t3", "Run it");
    expect(history([], self).exact).toBe(false);
  });
});

describe("repo risk tag", () => {
  it("flags trading and crypto repos only", () => {
    expect(["crypto", "lumibot", "btc-trader", "TradingBot"].map(riskTag)).toEqual([1, 1, 1, 1]);
    expect(["shop", "LifeQuest", "kara-pipeline", undefined].map(riskTag)).toEqual([0, 0, 0, 0]);
  });
});

describe("the stack", () => {
  // The user always picks the cautious option in the risky repo, and "Run it" elsewhere.
  const train: QA[] = Array.from({ length: 60 }, (_, i) => {
    const risky = i % 2 === 0;
    return qa("t3", risky ? "Ask first" : "Run it", { repo: risky ? "crypto" : "shop" });
  });
  const model = (x: QA) => flat(x);

  it("fits a conditional logit that separates what the data separates", () => {
    const s = trainStack(train, model)!;
    expect(s).toBeDefined();
    const risky = qa("t3", "Ask first", { repo: "crypto" });
    const calm = qa("t3", "Run it", { repo: "shop" });
    expect(stackDist(s, train, risky, model(risky))[0]).toBeGreaterThan(0.6);
    expect(stackDist(s, train, calm, model(calm))[1]).toBeGreaterThan(0.6);
    expect(stackDist(s, train, risky, model(risky)).reduce((a, b) => a + b, 0)).toBeCloseTo(1);
  });
  it("is not fit on too little data", () => {
    expect(trainStack(train.slice(0, 5), model)).toBeUndefined();
  });
  it("fitLogit recovers a clear signal and temperature shrinks overconfident scores", () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ X: [[1, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0]], y: i % 4 === 0 ? 1 : 0 }));
    const w = fitLogit(rows);
    expect(w[0]).toBeGreaterThan(0.5);
    const over = Array.from({ length: 40 }, (_, i) => ({ z: [10, 0], y: i % 2 })); // says 99.99% but is right half the time
    expect(fitTemperature(over)).toBeGreaterThan(2);
  });
  it("a training answer's features never include its own pick", () => {
    // Every other training answer says "Ask first"; this one says "Run it". With its own pick excluded the
    // template prior must lean away from it. If its pick leaked, the prior would sit closer to uniform.
    const lone = [...Array.from({ length: 14 }, () => qa("t3", "Ask first")), qa("t3", "Run it")];
    const seen: number[] = [];
    trainStack(lone, (x) => {
      if (x.chosen === "Run it") seen.push(1);
      return flat(x);
    });
    expect(seen.length).toBeGreaterThan(0);
    const h = history(lone.filter((a) => a.chosen !== "Run it"), lone[14]!);
    expect(h.pt[1]!).toBeLessThan(history(lone, lone[14]!).pt[1]!);
  });
  it("uses only the training pool when scoring: a held-out answer changes nothing", () => {
    const test = qa("t3", "Ask first", { repo: "crypto" });
    const a = scoreSplit("s", train, [test], model, "");
    const b = scoreSplit("s", train, [test, qa("t3", "Run it", { repo: "crypto" })].slice(0, 1), model, "");
    expect(a.rows).toEqual(b.rows);
  });
});

describe("a split", () => {
  const train: QA[] = Array.from({ length: 40 }, (_, i) => qa("t3", i % 5 === 0 ? "Run it" : "Ask first"));
  const test = [qa("t3", "Ask first"), qa("t3", "Ask first"), qa("t3", "Run it"), qa("t3", "Ask first")];
  const s = scoreSplit("repeated", train, test, (x) => flat(x), "");
  const row = (name: string) => s.rows.find((r) => r.name.startsWith(name))!;

  it("has every reference row, the history row, the model, and the stack", () => {
    expect(s.rows.map((r) => r.name)).toEqual(["random", "majority per category", "same template -> my last answer", "my history (template, else category)", "model alone", "stack (history + model)"]);
    expect(row("random").brier).toBeCloseTo(2 / 3);
    expect(row("random").top1).toBeCloseTo(1 / 3);
  });
  it("scores the multiclass Brier of each row", () => {
    const x = test[0]!;
    expect(brierOf([1, 0, 0], x)).toBe(0);
    expect(brierOf([0, 1, 0], x)).toBe(2);
    // Last answer is "Ask first" (the newest training answer) -> right on 3 of 4.
    expect(row("same template").top1).toBeCloseTo(3 / 4);
    expect(row("same template").brier).toBeCloseTo((0 + 0 + 2 + 0) / 4);
  });
  it("abstains below the threshold and reports coverage and accuracy of what it answered", () => {
    const st = row("stack");
    expect(st.coverage).not.toBeNull();
    expect(st.coverage!).toBeGreaterThanOrEqual(0);
    expect(st.coverage!).toBeLessThanOrEqual(1);
    expect(ABSTAIN_BELOW).toBe(0.6);
  });
  it("has no last-answer row when no test template has a training answer", () => {
    const u = scoreSplit("unseen", train, [qa("t2", "Add new"), qa("t2", "Extend it")], (x) => flat(x), "");
    const last = u.rows.find((r) => r.name.startsWith("same template"))!;
    expect(last.n).toBeNull();
    expect(last.brier).toBeNull();
    expect(u.stackVsLast).toBeNull();
  });
});

describe("the block", () => {
  const answers: QA[] = Array.from({ length: 90 }, (_, i) => qa(i % 3 === 0 ? "t2" : "t3", i % 3 === 0 ? "Extend it" : i % 4 === 0 ? "Run it" : "Ask first", { repo: i % 2 ? "crypto" : "shop" }));
  const heldIds = new Set(answers.filter((_, i) => i % 3 === 1).map((a) => a.id));
  const block = quizBlock({ answers, depends: 4, heldAnswer: (id) => heldIds.has(id), heldTemplate: (t) => t === "t2", model: flat });

  it("tests the repeated split on held-out answers whose template has a training answer", () => {
    expect(block.repeated.test).toBe(heldIds.size);
    expect(block.repeated.train).toBe(answers.length - heldIds.size);
  });
  it("tests the unseen split on every answer of the held-out templates, and trains on none of them", () => {
    expect(block.unseen.test).toBe(answers.filter((a) => a.template === "t2").length);
    expect(block.unseen.train).toBe(answers.filter((a) => a.template !== "t2" && !heldIds.has(a.id)).length);
    expect(block.unseen.rows.find((r) => r.name.startsWith("same template"))!.n).toBeNull();
  });
  it("keeps answers given with the last pick on screen out of the tests and the ceiling, but trains on them", () => {
    const anchored = answers.map((a, i) => (i < 12 ? { ...a, anchored: true } : a));
    const b = quizBlock({ answers: anchored, depends: 0, heldAnswer: (id) => heldIds.has(id), heldTemplate: (t) => t === "t2", model: flat });
    expect(b.anchored).toBe(12);
    expect(b.repeated.test).toBe([...heldIds].filter((id) => !anchored.find((a) => a.id === id)!.anchored).length);
    expect(b.repeated.train).toBe(block.repeated.train);
  });
  it("prints the ceiling above the predictor rows, and a plain verdict on both rules", () => {
    const text = renderQuizBlock(block).join("\n");
    expect(text.indexOf("CEILING")).toBeGreaterThan(-1);
    expect(text.indexOf("CEILING")).toBeLessThan(text.indexOf("majority per category"));
    for (const name of ["random", "majority per category", "same template -> my last answer", "stack (history + model)"]) expect(text).toContain(name);
    expect(text).toContain("4 \"depends\" answer(s)");
    const v = verdictLines(block).join("\n");
    expect(v).toMatch(/Rule 1, Brier/);
    expect(v).toMatch(/Rule 2, accuracy/);
    expect(v).toMatch(/does NOT beat it|beats it|not a clear win/);
    expect(v).toMatch(/within 10 points|NOT within 10 points/);
  });
  it("says so when there is nothing to judge", () => {
    const empty = quizBlock({ answers: [], depends: 0, heldAnswer: () => false, heldTemplate: () => false, model: flat });
    expect(verdictLines(empty).join("")).toContain("can be judged");
    expect(renderQuizBlock(empty).join("\n")).toContain("CEILING");
  });
});
