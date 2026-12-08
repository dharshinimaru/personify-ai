import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildDeepQuiz, deepAnswers, deepQuizCommand, DEEP_KEY, DEPENDS_OPTION, isHeldOut, isTemplateHeldOut, labelIdOf, lastTimePicked, parseDeepAnswer, runDeepQuiz, savedSet, scorableAnswers, templateKey, templateKeys, withFixedOrder, type DeepContext } from "../src/cli/deepQuiz.js";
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
  it("keeps one fixed option order per template, whichever question it makes", () => {
    const byTemplate = new Map<string, string[][]>();
    for (const q of set) byTemplate.set(q.template, [...(byTemplate.get(q.template) ?? []), q.options]);
    expect(byTemplate.size).toBeLessThan(set.length);
    for (const orders of byTemplate.values()) for (const o of orders) expect(o).toEqual(orders[0]);
    expect(new Set(templateKeys()).size).toBe(templateKeys().length);
    expect(set.every((q) => q.template === templateKey(q.kind, q.options))).toBe(true);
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

describe("the 30% of templates held out for the unseen-templates test", () => {
  it("is a stable share of templates that depends only on the template", () => {
    const keys = Array.from({ length: 2000 }, (_, i) => `risk|t${i}`);
    const share = keys.filter(isTemplateHeldOut).length / keys.length;
    expect(share).toBeGreaterThan(0.26);
    expect(share).toBeLessThan(0.34);
    expect(keys.map(isTemplateHeldOut)).toEqual(keys.map(isTemplateHeldOut));
  });
});

describe("reading an answer", () => {
  const o = ["A", "B"];
  it("a number, a number with a note, or the last option (Depends) with its condition", () => {
    expect(parseDeepAnswer("2", o)).toEqual({ chosen: "B" });
    expect(parseDeepAnswer("2 but only with tests", o)).toEqual({ chosen: "B", depends: "but only with tests" });
    expect(parseDeepAnswer("3 only if the change is tiny", o)).toEqual({ chosen: "depends", depends: "only if the change is tiny" });
    expect(parseDeepAnswer("d only if the change is tiny", o)).toEqual({ chosen: "depends", depends: "only if the change is tiny" });
    expect(parseDeepAnswer("depends: it varies", o)).toEqual({ chosen: "depends", depends: "it varies" });
  });
  it("a bare Depends has no condition yet, so the caller must ask for it", () => {
    expect(parseDeepAnswer("3", o)).toEqual({ chosen: "depends" });
    expect(parseDeepAnswer("d", o)).toEqual({ chosen: "depends" });
  });
  it("rejects out-of-range and non-answers, and redacts what they type", () => {
    for (const bad of ["0", "4", "31", "99", "maybe", "2x", "-1"]) expect(parseDeepAnswer(bad, o)).toBeUndefined();
    expect(parseDeepAnswer("d ask bob@example.com first", o)?.depends).toBe("ask [email] first");
  });
});

describe("answering and resuming", () => {
  const set = buildDeepQuiz(ctx);
  const now = () => new Date("2026-12-07T10:00:00Z");

  it("saves quiz labels of kind choice with the kind, repo and option, and skips come back", async () => {
    const store = openStore(":memory:");
    const dep = set[2]!.options.length + 1;
    const io = scriptedPrompter(["1", "", `${dep} it depends on the tests`, "q"]);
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

  it("shows Depends as the last option of every question", async () => {
    const store = openStore(":memory:");
    const io = scriptedPrompter(["q"]);
    await runDeepQuiz(store, io, set, now);
    const out = io.out.join("\n");
    expect(out).toContain(`    ${set[0]!.options.length + 1}. ${DEPENDS_OPTION}`);
    expect(out).toContain("Pick");
  });

  it("re-asks an out-of-range pick instead of dropping it, and never saves it", async () => {
    const store = openStore(":memory:");
    const n = set[0]!.options.length;
    const io = scriptedPrompter([String(n + 2), "31", "maybe", "2", "q"]);
    expect(await runDeepQuiz(store, io, set, now)).toBe(1);
    const out = io.out.join("\n");
    expect(out.match(/isn't one of the options/g)).toHaveLength(3);
    expect(deepAnswers(store)).toHaveLength(1);
    expect(deepAnswers(store)[0]).toMatchObject({ id: labelIdOf(set[0]!.id), chosen: set[0]!.options[1] });
  });

  it("asks what a bare Depends depends on, and keeps it as the condition", async () => {
    const store = openStore(":memory:");
    const n = set[0]!.options.length;
    await runDeepQuiz(store, scriptedPrompter([String(n + 1), "when the repo has CI", "q"]), set, now);
    expect(deepAnswers(store)[0]).toMatchObject({ chosen: "depends", depends: "when the repo has CI" });
    // An empty condition is not an answer: it asks for the pick again.
    const other = openStore(":memory:");
    const io = scriptedPrompter([String(n + 1), "", "1", "q"]);
    await runDeepQuiz(other, io, set, now);
    expect(io.out.join("\n")).toContain("needs the condition");
    expect(deepAnswers(other)[0]).toMatchObject({ chosen: set[0]!.options[0] });
  });

  it("answers that were dropped before (never saved) come back as unanswered", async () => {
    const store = openStore(":memory:");
    await runDeepQuiz(store, scriptedPrompter(["1", "1", "9", "", "q"]), set, now);
    const again = scriptedPrompter(["q"]);
    await runDeepQuiz(store, again, set, now);
    const out = again.out.join("\n");
    expect(out).toContain("2 of 100 answered");
    expect(out).toContain(`3/100 · ${set[2]!.kind.replace(/_/g, " ")}`);
  });

  it("shows 'Last time' only in review mode, and marks those answers as anchored", async () => {
    const same = set.find((q, i) => i > 0 && set.slice(0, i).some((p) => p.template === q.template))!;
    const first = set.find((q) => q.template === same.template)!;
    const upto = set.filter((q) => q.id !== same.id).slice(0, set.indexOf(same));
    expect(upto).toContain(first);
    const answers = upto.map(() => "1");
    for (const review of [false, true]) {
      const store = openStore(":memory:");
      await runDeepQuiz(store, scriptedPrompter(answers), upto, now);
      const io = scriptedPrompter(["2"]);
      await runDeepQuiz(store, io, [...upto, same], now, { review });
      const out = io.out.join("\n");
      if (review) {
        expect(out).toContain(`Last time (repo ${first.repo}) you picked: ${first.options[0]}`);
        expect(deepAnswers(store).find((l) => l.id === labelIdOf(same.id))?.anchored).toBe(true);
      } else {
        expect(out).not.toContain("Last time");
        expect(deepAnswers(store).find((l) => l.id === labelIdOf(same.id))?.anchored).toBeUndefined();
      }
    }
  });

  it("describes a past Depends answer with its condition", () => {
    const q = set[0]!;
    const other = { id: "quiz:x", source: "quiz" as const, ts: "2026-01-01T00:00:00Z", repo: "shop", kind: "choice" as const, choiceKind: q.kind, subject: "s", options: [...q.options].reverse(), chosen: "depends", depends: "if CI is red" };
    expect(lastTimePicked(q, [other])).toEqual({ repo: "shop", text: `${DEPENDS_OPTION}: if CI is red` });
  });

  it("puts an older saved set's shuffled options back in the template's order", () => {
    const q = set[0]!;
    const old = { ...q, options: [...q.options].reverse(), template: undefined as never };
    expect(withFixedOrder(old).options).toEqual(q.options);
    expect(withFixedOrder(old).template).toBe(q.template);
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
