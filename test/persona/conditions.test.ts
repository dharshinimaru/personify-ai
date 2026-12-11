/** "It depends" is an answer: asked on cards and quizzes, kept, and used by the model. */
import { afterEach, describe, expect, it } from "vitest";
import { runQuiz, type QuizCase } from "../../src/cli/quiz.js";
import { scriptedPrompter } from "../../src/cli/io.js";
import { openStore, type Store } from "../../src/daemon/store.js";
import { conditionInReason, factsOf, matchFeatures, parseCondition } from "../../src/persona/conditions.js";
import { reviewSession, teachSession } from "../../src/ui/review.js";
import { buildModel, predict } from "../../src/v3/model.js";
import { loadRecords, type V3Record } from "../../src/v3/record.js";
import { tempHome } from "../cli/helpers.js";

let t: ReturnType<typeof tempHome>;
let store: Store;
afterEach(() => {
  store?.close();
  t?.cleanup();
});

const NOW = new Date("2026-06-10T09:00:00.000Z");

const rec = (id: string, over: Partial<V3Record> = {}): V3Record => ({
  id,
  kind: "dependency",
  repo: "app",
  sessionId: "s1",
  ts: new Date(NOW.getTime() - 60_000).toISOString(),
  context: "ran: npm install left-pad",
  features: {},
  options: ["proceed", "check"],
  choice: "proceed",
  source: "live",
  weight: 2,
  ...over,
});

const situation = (stage: "prototype" | "production") => ({ taskType: "feature" as const, language: "typescript" as const, framework: "none" as const, step: 1, minutes: 1, filesChanged: 0, testsRun: false, pendingFiles: 0, pendingLines: 0, away: false, stage, deadline: false });

describe("reading a condition", () => {
  it("finds the features a situation has, and keeps the words otherwise", () => {
    expect(matchFeatures("whether tests exist")).toEqual(["tests"]);
    expect(matchFeatures("if it's a prototype")).toEqual(["stage"]);
    expect(matchFeatures("how big the change is, and the deadline")).toEqual(["size", "deadline"]);
    expect(matchFeatures("if I'm away")).toEqual(["away"]);
    expect(parseCondition("who wrote the module", "t")).toMatchObject({ features: [], text: "who wrote the module" });
    expect(parseCondition("  ", "t")).toBeUndefined();
    expect(conditionInReason("fine because it's only a prototype", "t")?.features).toEqual(["stage"]);
    expect(conditionInReason("I like small diffs", "t")).toBeUndefined();
    expect(factsOf({ stage: "unknown", testsExist: false, pendingFiles: 5 })).toEqual({ tests: "no", size: "large" });
  });
});

describe("the model", () => {
  const cases = (): V3Record[] => [
    ...Array.from({ length: 6 }, (_, i) => rec(`p${i}`, { situation: situation("prototype"), choice: "proceed" })),
    ...Array.from({ length: 6 }, (_, i) => rec(`q${i}`, { situation: situation("production"), choice: "check" })),
  ];
  const at = (records: V3Record[], stage: "prototype" | "production") => predict(buildModel(records), { kind: "dependency", repo: "app", context: "ran: npm install left-pad", ts: NOW.toISOString(), facts: factsOf(situation(stage)) });

  it("without a condition, both contexts look the same; with one, they part", () => {
    expect(Math.abs(at(cases(), "prototype").pCheck - at(cases(), "production").pCheck)).toBeLessThan(0.01);
    const named = [...cases(), rec("c", { choice: undefined, condition: { features: ["stage"], at: NOW.toISOString(), from: "answer" } })];
    expect(at(named, "prototype").pick).toBe("proceed");
    expect(at(named, "production").pick).toBe("check");
    // Counts quoted to the agent are from this side only.
    expect(at(named, "production").prior).toMatchObject({ kindN: 6, kindCheck: 6 });
  });
});

describe("answering d", () => {
  it("on a review card: asks on what, keeps it, and doesn't deal the card again", async () => {
    t = tempHome();
    store = openStore(t.env.dbPath);
    store.upsertV3(rec("a", { outcome: "proceed", worth: true, pCheck: 0.4, confidence: 0.6, unsure: true, choice: undefined }));
    const io = scriptedPrompter(["d", "whether tests exist"]);
    await reviewSession(store, io, { now: NOW, dir: t.env.personifyDir });
    expect(io.out.join("\n")).toContain('On what? (e.g. "whether tests exist", "if it\'s a prototype")');
    expect(store.getV3("a")).toMatchObject({ condition: { features: ["tests"], text: "whether tests exist" } });
    expect(store.getV3("a")!.verdict).toBeUndefined();
    const again = scriptedPrompter([]);
    await reviewSession(store, again, { now: NOW, dir: t.env.personifyDir });
    expect(again.out.join("\n")).toContain("Nothing to check right now.");
  });

  it("on a teach card, keeping what history already said", async () => {
    t = tempHome();
    store = openStore(t.env.dbPath);
    store.upsertV3(rec("h:1", { source: "history", context: "ran: npm install zod" }));
    const io = scriptedPrompter(["d", "if it's a prototype"]);
    await teachSession(store, io, "dependencies", { now: NOW, dir: t.env.personifyDir });
    expect(store.getV3("h:1")).toMatchObject({ choice: "proceed", source: "history", condition: { features: ["stage"] } });
  });

  it("in the quiz", async () => {
    t = tempHome();
    store = openStore(t.env.dbPath);
    const cases: QuizCase[] = [{ kind: "permission", subject: "Bash: git push", prompt: "The agent wants to run: git push. Allow it? [y/n]" }];
    await runQuiz(store, scriptedPrompter(["d", "only if tests pass"]), cases, () => NOW);
    expect(store.listLabels("quiz")[0]).toMatchObject({ chosen: "depends", depends: "only if tests pass" });
    expect(loadRecords(store)[0]).toMatchObject({ condition: { features: ["tests"] } });
    expect(loadRecords(store)[0]!.choice).toBeUndefined();
  });
});
