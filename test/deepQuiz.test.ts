import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildDeepQuiz, deepAnswers, deepQuizCommand, DEEP_KEY, isHeldOut, parseDeepAnswer, runDeepQuiz, savedSet, scorableAnswers, type DeepContext } from "../src/cli/deepQuiz.js";
import { CHOICE_KINDS } from "../src/cli/choices.js";
import { scriptedPrompter } from "../src/cli/io.js";
import { ActionPrior, priorFromQuiz } from "../src/daemon/actionPrior.js";
import { openStore } from "../src/daemon/store.js";
import { pastAnswers } from "../src/engine/behaviour/question.js";
import { workEvidence } from "../src/engine/behaviour/work.js";
import { tempHome } from "./cli/helpers.js";

const files = (p: string, n = 12): string[] => Array.from({ length: n }, (_, i) => `${p}/mod${i}.ts`);
const ctx: DeepContext = {
  repos: [{ name: "shop", files: files("src/api") }, { name: "blog", files: files("lib") }],
  commands: [{ subject: "git push", repo: "shop" }, { subject: "npm install", repo: "blog" }],
  goals: [{ goal: "add pagination to the orders list", repo: "shop" }, { goal: "fix the broken RSS feed", repo: "blog" }],
};

describe("the question set", () => {
  const set = buildDeepQuiz(ctx);
  it("is 100 questions, 20 of each kind, with 2 to 4 options and unique ids", () => {
    expect(set).toHaveLength(100);
    for (const k of CHOICE_KINDS) expect(set.filter((q) => q.kind === k)).toHaveLength(20);
    expect(set.every((q) => q.options.length >= 2 && q.options.length <= 4)).toBe(true);
    expect(new Set(set.map((q) => q.id)).size).toBe(100);
    expect(new Set(set.map((q) => q.stem)).size).toBe(100);
  });
  it("interleaves the kinds, so any prefix is even", () => {
    expect(set.slice(0, 20).map((q) => q.kind).sort()).toEqual(CHOICE_KINDS.flatMap((k) => [k, k, k, k]).sort());
  });
  it("is made from the real repos, files, commands and goals", () => {
    expect(set.some((q) => q.stem.includes("src/api/mod"))).toBe(true);
    expect(set.some((q) => q.stem.includes("`git push`") || q.stem.includes("`npm install`"))).toBe(true);
    expect(set.some((q) => q.stem.includes("add pagination to the orders list"))).toBe(true);
    expect(new Set(set.map((q) => q.repo))).toEqual(new Set(["shop", "blog"]));
  });
  it("is deterministic, and option wording is the template's, not the file's", () => {
    expect(buildDeepQuiz(ctx)).toEqual(set);
    expect(set.every((q) => q.options.every((o) => !/mod\d|src\/api|lib\//.test(o)))).toBe(true);
  });
  it("skips templates it has no real command or goal for, and asks nothing with no repo", () => {
    const bare = buildDeepQuiz({ ...ctx, commands: [], goals: [] });
    expect(bare.length).toBeGreaterThan(0);
    expect(bare.every((q) => !q.stem.includes("`"))).toBe(true);
    expect(buildDeepQuiz({ repos: [], commands: [], goals: [] })).toEqual([]);
  });
});

describe("the 30% hold-out", () => {
  it("is a stable pseudo-random 30% that depends only on the question id", () => {
    const ids = Array.from({ length: 2000 }, (_, i) => `dq:${i}`);
    const held = ids.filter(isHeldOut).length / ids.length;
    expect(held).toBeGreaterThan(0.26);
    expect(held).toBeLessThan(0.34);
    expect(ids.map(isHeldOut)).toEqual(ids.map(isHeldOut));
  });
});

describe("reading an answer", () => {
  const o = ["A", "B", "C"];
  it("a number, a number with a note, or depends", () => {
    expect(parseDeepAnswer("2", o)).toEqual({ chosen: "B" });
    expect(parseDeepAnswer("3 but only with tests", o)).toEqual({ chosen: "C", depends: "but only with tests" });
    expect(parseDeepAnswer("d only if the change is tiny", o)).toEqual({ chosen: "depends", depends: "only if the change is tiny" });
    expect(parseDeepAnswer("depends: it varies", o)).toEqual({ chosen: "depends", depends: "it varies" });
  });
  it("rejects anything else, and redacts what they type", () => {
    for (const bad of ["", "0", "4", "maybe", "d"]) expect(parseDeepAnswer(bad, o)).toBeUndefined();
    expect(parseDeepAnswer("d ask bob@example.com first", o)?.depends).toBe("ask [email] first");
  });
});

describe("answering and resuming", () => {
  const set = buildDeepQuiz(ctx);
  const now = () => new Date("2026-12-07T10:00:00Z");

  it("saves quiz labels of kind choice with the kind, repo and option, and skips come back", async () => {
    const store = openStore(":memory:");
    const io = scriptedPrompter(["1", "", "d it depends on the tests", "q"]);
    expect(await runDeepQuiz(store, io, set, now)).toBe(2);
    const labels = deepAnswers(store);
    expect(labels).toHaveLength(2);
    expect(labels[0]).toMatchObject({ source: "quiz", kind: "choice", choiceKind: set[0]!.kind, repo: set[0]!.repo, chosen: set[0]!.options[0], subject: set[0]!.stem, options: set[0]!.options });
    expect(labels[1]).toMatchObject({ chosen: "depends", depends: "it depends on the tests", choiceKind: set[2]!.kind });
    // Next time: the skipped question (the 2nd) comes first.
    const again = scriptedPrompter(["q"]);
    await runDeepQuiz(store, again, set, now);
    expect(again.out.join("\n")).toContain("2 of 100 answered");
    expect(again.out.join("\n")).toContain(`2/100 · ${set[1]!.kind.replace(/_/g, " ")}`);
  });

  it("answers stay out of every other learner and test set; a bare 'depends' isn't scored", async () => {
    const store = openStore(":memory:");
    await runDeepQuiz(store, scriptedPrompter(["1", "d it varies", "2"]), set, now);
    expect(pastAnswers(store)).toEqual([]);
    expect(workEvidence(store)).toEqual([]);
    expect(priorFromQuiz(store.listLabels("quiz"), new ActionPrior()).stats("Bash: git push").n).toBe(0);
    expect(scorableAnswers(store.listLabels("quiz"))).toHaveLength(2);
  });
});

describe("personify quiz --deep", () => {
  let t: ReturnType<typeof tempHome> | undefined;
  afterEach(() => {
    t?.cleanup();
    t = undefined;
  });

  it("makes the set once from a real checkout, then resumes where it stopped", async () => {
    t = tempHome();
    const root = join(t.home, "code", "shop");
    mkdirSync(join(root, "src"), { recursive: true });
    for (let i = 0; i < 6; i++) writeFileSync(join(root, "src", `m${i}.ts`), "export {}\n");
    writeFileSync(join(root, ".env"), "SECRET=1\n");
    for (const args of [["init", "-q"], ["add", "-A"]]) execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
    const store = openStore(t.env.dbPath);
    store.saveSettings({ userId: "local", confidenceThreshold: 0.9, preferAskOverGuess: true, redLines: [], escalation: { desktop: false }, shareAnonymousDecisions: false, includedRepos: [root] });
    store.close();

    const first = scriptedPrompter(["1", "2", "q"]);
    expect(await deepQuizCommand(t.env, first)).toBe(0);
    expect(first.out.join("\n")).toMatch(/Made \d+ questions from 1 repo/);
    expect(first.out.join("\n")).toContain("fewer than 100");
    const second = scriptedPrompter(["q"]);
    await deepQuizCommand(t.env, second);
    expect(second.out.join("\n")).toMatch(/2 of \d+ answered/);
    expect(second.out.join("\n")).not.toContain("Made ");

    const check = openStore(t.env.dbPath);
    expect(savedSet(check).length).toBeGreaterThan(50);
    expect(check.getKv(DEEP_KEY)).not.toContain(".env");
    expect(deepAnswers(check)).toHaveLength(2);
    check.close();
  });

  it("says so when no included repo is a git checkout", async () => {
    t = tempHome();
    const store = openStore(t.env.dbPath);
    store.saveSettings({ userId: "local", confidenceThreshold: 0.9, preferAskOverGuess: true, redLines: [], escalation: { desktop: false }, shareAnonymousDecisions: false, includedRepos: [join(t.home, "nowhere")] });
    store.close();
    const io = scriptedPrompter([]);
    expect(await deepQuizCommand(t.env, io)).toBe(1);
    expect(io.out.join("\n")).toContain("nothing to ask");
  });
});
