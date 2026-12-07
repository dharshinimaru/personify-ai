import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { importReviewsCommand, type GhGet } from "../src/cli/importReviews.js";
import { scriptedPrompter } from "../src/cli/io.js";
import { quizCases, quizCommand, QUIZ_SIZE, runQuiz } from "../src/cli/quiz.js";
import { confirmRule } from "../src/cli/rulesCmd.js";
import { ActionPrior, priorFromQuiz } from "../src/daemon/actionPrior.js";
import { openStore } from "../src/daemon/store.js";
import { pastAnswers, optionPrior } from "../src/engine/behaviour/question.js";
import { workEvidence, workPrior } from "../src/engine/behaviour/work.js";
import { candidateRules, condense } from "../src/ingest/reviews.js";
import { makeRepo, tempHome, writeTranscript } from "./cli/helpers.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures/github");
const read = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8"));

/** Recorded responses only: never real GitHub. */
function fixtureGh(): { get: GhGet; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    get: (path) => {
      asked.push(path);
      if (path === "user") return read("user");
      if (path.startsWith("repos/acme/shop/pulls?")) return path.endsWith("page=1") ? read("pulls") : [];
      const m = path.match(/^repos\/acme\/shop\/pulls\/(\d+)\/(reviews|comments|files)/);
      if (m) return read(`${m[2]}_${m[1]}`);
      throw new Error(`no fixture for ${path}`);
    },
  };
}

let t: ReturnType<typeof tempHome> | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
});

function setUp(): { env: ReturnType<typeof tempHome>["env"]; root: string } {
  t = tempHome();
  const root = makeRepo(t.home, "shop");
  const store = openStore(t.env.dbPath);
  store.saveSettings({ userId: "local", confidenceThreshold: 0.9, preferAskOverGuess: true, redLines: [], escalation: { desktop: false }, shareAnonymousDecisions: false, includedRepos: [root] });
  store.close();
  return { env: t.env, root };
}

describe("importing PR reviews", () => {
  it("asks first, and reads nothing on no", async () => {
    const { env } = setUp();
    const gh = fixtureGh();
    const io = scriptedPrompter(["n"]);
    expect(await importReviewsCommand(["--repo", "acme/shop"], env, io, gh.get, () => "")).toBe(0);
    expect(gh.asked).toEqual([]);
    expect(io.out.join("\n")).toContain("Nothing was read");
  });

  it("refuses a repo you did not include", async () => {
    const { env } = setUp();
    const gh = fixtureGh();
    expect(await importReviewsCommand(["--repo", "acme/other", "--yes"], env, scriptedPrompter([]), gh.get, () => "")).toBe(1);
    expect(gh.asked).toEqual([]);
  });

  it("keeps your verdicts as labels and a point made 3 times as a rule that is off until confirmed", async () => {
    const { env } = setUp();
    const gh = fixtureGh();
    const out = join(t!.home, "team.json");
    expect(await importReviewsCommand(["--repo", "acme/shop", "--out", out], env, scriptedPrompter(["y"]), gh.get, () => "")).toBe(0);
    let store = openStore(env.dbPath);
    const labels = store.listLabels("pr_review");
    expect(labels.map((l) => l.yes)).toEqual([true, true, true, false]);
    expect(labels[0]).toMatchObject({ repo: "shop", files: ["src/api/orders.ts"], kind: "work" });
    const [rule] = store.listRules();
    expect(rule).toMatchObject({ active: false, confirmedByUser: false, timesSeen: 3 });
    expect(rule!.text.toLowerCase()).toContain("handler into core");
    expect(workPrior({ files: ["src/api/new.ts"] }, "shop", workEvidence(store)).worst).toMatchObject({ n: 2, bad: 1.5 });
    store.close();

    expect(confirmRule(env, rule!.id).ok).toBe(true);
    store = openStore(env.dbPath);
    expect(store.listRules({ activeOnly: true })).toHaveLength(1);
    expect(JSON.stringify([store.listLabels(), store.listRules()]) + readFileSync(out, "utf8")).not.toContain("SECRET");
    store.close();
    expect((JSON.parse(readFileSync(out, "utf8")) as { reviews: { reviewer: string }[] }).reviews.filter((r) => r.reviewer === "reviewer-b")).toHaveLength(4);

    // Again: nothing doubles.
    await importReviewsCommand(["--repo", "acme/shop", "--yes"], env, scriptedPrompter([]), fixtureGh().get, () => "");
    store = openStore(env.dbPath);
    expect(store.listLabels("pr_review")).toHaveLength(4);
    expect(store.listRules()).toHaveLength(1);
    store.close();
  });

  it("only proposes a rule when the point repeats on three pull requests", () => {
    const record = (pr: number, comment: string) => ({ repo: "a/b", pr, reviewer: "r", verdict: "changes_requested" as const, submitted_at: "", paths: [], additions: 0, deletions: 0, comments: [comment] });
    expect(candidateRules([record(1, "add a test for this branch"), record(1, "add a test for this branch"), record(2, "add a test for this branch")])).toEqual([]);
    expect(condense("```\ncode\n```")).toBe("");
  });
});

describe("the quiz", () => {
  it("never asks about a mangled command", () => {
    const { env, root } = setUp();
    const store = openStore(env.dbPath);
    for (const [i, proposed] of ["Bash: (npm run", "Bash: python3 <redacted>", "Bash: git status"].entries()) {
      store.upsertDecision({ id: `m${i}`, userId: "local", timestamp: "2026-01-01T00:00:00Z", source: "history", type: "ask_or_proceed", context: { repo: "shop", stack: [], phase: "unknown" }, options: [], proposed, chosen: "accept", signal: "accept", outcome: { status: "kept" } });
    }
    const asked = quizCases(store, [], [root]).filter((c) => c.kind === "permission").map((c) => c.subject);
    expect(asked).toContain("Bash: git status");
    expect(asked.join()).not.toMatch(/[(<]/);
    store.close();
  });

  function withHistory() {
    const { env, root } = setUp();
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "x", build: "y", lint: "z" } }));
    const base = { sessionId: "q1", cwd: root, timestamp: "2026-02-01T10:00:00Z" };
    writeTranscript(env, "q1", root, [
      { ...base, type: "user", message: { role: "user", content: "add the orders endpoint" } },
      { ...base, type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: `${root}/src/api/orders.ts`, old_string: "a", new_string: "b" } }] } },
      { ...base, type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "a1", name: "AskUserQuestion", input: { questions: [{ question: "Where should the helper go?", options: [{ label: "src/util" }, { label: "src/lib" }] }] } }] } },
      { ...base, type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Done. I added the orders endpoint and wired it into the router for you." }] } },
    ]);
    return { env, root };
  }

  it("makes up to 10 cases of all four kinds and stores the answers as quiz labels", async () => {
    const { env, root } = withHistory();
    const io = scriptedPrompter(["y", "y", "n", "y", "n", "y", "2"]);
    expect(await quizCommand(env, io)).toBe(0);
    const store = openStore(env.dbPath);
    const labels = store.listLabels("quiz");
    expect(new Set(labels.map((l) => l.kind))).toEqual(new Set(["permission", "work", "done", "question"]));
    expect(labels.find((l) => l.kind === "work")!.yes).toBe(true); // "keep it? n" = would send it back
    expect(labels.find((l) => l.kind === "question")!.chosen).toBe("src/lib");
    expect(quizCases(store, [], [root]).length).toBeLessThanOrEqual(QUIZ_SIZE);
    // Half weight, and never part of the permission log that readiness reads.
    expect(priorFromQuiz(labels, new ActionPrior()).stats("Bash:npm run").approved % 0.5).toBe(0);
    expect(optionPrior({ text: "x", options: ["src/util", "src/lib"], multiSelect: false }, pastAnswers(store)[0]!.category, "shop", pastAnswers(store)).n).toBe(0.5);
    expect(existsSync(join(env.personifyDir, "permission-log.jsonl"))).toBe(false);
    store.close();
  });

  it("stops at q and skips blank answers", async () => {
    const { env, root } = withHistory();
    const store = openStore(env.dbPath);
    expect(await runQuiz(store, scriptedPrompter(["", "y", "q", "y"]), quizCases(store, [], [root]))).toBe(1);
    store.close();
  });
});
