import { afterEach, describe, expect, it } from "vitest";
import { buildDeepQuiz, heldOut, labelIdOf, scorableAnswers, type DeepContext } from "../src/cli/deepQuiz.js";
import { evalCommand } from "../src/cli/eval.js";
import { renderEval, summarizeKind, type EvalSummary, type Pair } from "../src/cli/evalStats.js";
import type { ScoringEngine } from "../src/daemon/localScoring.js";
import { openStore } from "../src/daemon/store.js";
import type { LlmClient } from "../src/engine/llm.js";
import { makeRepo, tempHome, writeTranscript } from "./cli/helpers.js";

let t: ReturnType<typeof tempHome> | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
});

const ctx: DeepContext = {
  repos: [{ name: "app", files: Array.from({ length: 12 }, (_, i) => `src/api/m${i}.ts`) }, { name: "web", files: Array.from({ length: 12 }, (_, i) => `ui/c${i}.ts`) }],
  commands: [{ subject: "git push", repo: "app" }],
  goals: [{ goal: "add pagination to the orders list", repo: "app" }],
};

function setUp(answered: number): { env: ReturnType<typeof tempHome>["env"]; questions: ReturnType<typeof buildDeepQuiz> } {
  t = tempHome();
  const root = makeRepo(t.home, "app");
  const lines: object[] = [];
  for (let i = 0; i < 6; i++) {
    const base = { sessionId: "s0", cwd: root, timestamp: `2026-02-01T10:${String(i * 5).padStart(2, "0")}:00Z` };
    lines.push({ ...base, type: "user", message: { role: "user", content: "add the next piece" } });
    lines.push({ ...base, type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: `u${i}`, name: "Edit", input: { file_path: `${root}/src/a.ts`, old_string: "x", new_string: "y" } }] } });
    lines.push({ ...base, type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } });
  }
  writeTranscript(t.env, "s0", root, lines);
  const store = openStore(t.env.dbPath);
  store.saveSettings({ userId: "local", confidenceThreshold: 0.9, preferAskOverGuess: true, redLines: [], escalation: { desktop: false }, shareAnonymousDecisions: false, includedRepos: [root] });
  const questions = buildDeepQuiz(ctx);
  for (const [i, q] of questions.slice(0, answered).entries()) {
    store.upsertLabel({ id: labelIdOf(q.id), source: "quiz", ts: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(), repo: q.repo, kind: "choice", choiceKind: q.kind, subject: q.stem, options: q.options, chosen: q.options[i % q.options.length]! });
  }
  store.close();
  return { env: t.env, questions };
}

const scoring: ScoringEngine = {
  version: "t",
  score: async (input) =>
    Object.fromEntries(
      Object.entries(input.questions).map(([k, q]) => [k, q.type === "choice" ? { type: "choice", distribution: Object.fromEntries(q.options.map((o, i) => [o, i === 0 ? 0.6 : 0.4 / (q.options.length - 1)])) } : { type: "noul", p: 0.3 }]),
    ) as never,
};

describe("the deep-quiz split in `personify eval`", () => {
  it("holds out the fixed 30%, and neither side ever sees a held-out answer", async () => {
    const { env, questions } = setUp(60);
    const prompts: string[] = [];
    const baseline: LlmClient = {
      complete: async ({ user }) => {
        prompts.push(user);
        const options = JSON.parse(/"options":(\[[^\]]*\])/.exec(user)?.[1] ?? "[]") as string[];
        return options.length ? JSON.stringify({ choice: options[0], p: 0.6 }) : '{"p": 0.5}';
      },
    };
    const llm: LlmClient = { complete: async () => '{"p_object": 0.2, "ruleIds": []}' };
    const r = await evalCommand(["--dry-run"], env, { llm, scoring, baseline, log: () => undefined });
    expect(r.code).toBe(0);

    const store = openStore(env.dbPath);
    const all = scorableAnswers(store.listLabels("quiz"));
    store.close();
    const held = all.filter(heldOut);
    const train = all.filter((l) => !heldOut(l));
    expect(held.length).toBeGreaterThan(8);
    expect(train.length + held.length).toBe(60);

    // Notes: only training answers, and never a held-out one.
    const memories = prompts.map((p) => /<memory>([\s\S]*?)<\/memory>/.exec(p)?.[1] ?? "").filter((m) => m.includes("What I picked"));
    expect(memories.length).toBeGreaterThan(0);
    for (const l of held) for (const m of memories) expect(m).not.toContain(l.subject);
    // Leave-one-out: while a training answer is being scored, its own line is not in its notes.
    const loo = train.filter((l) => memories.some((m) => !m.includes(l.subject)));
    expect(loo.length).toBe(train.length);
    // The held-out answers are the ones scored in the situation.
    for (const l of held) expect(prompts.some((p) => p.includes("<situation>") && p.includes(JSON.stringify(l.subject).slice(1, -1)))).toBe(true);
  });

  it("adds a quiz row only when there are answers, scored on the held-out ones, with a chance line", async () => {
    const none = setUp(0);
    const llm: LlmClient = { complete: async () => '{"p_object": 0.2, "ruleIds": []}' };
    const baseline: LlmClient = { complete: async () => '{"p": 0.5}' };
    const without = await evalCommand(["--dry-run", "--json", `${none.env.personifyDir}/e.json`], none.env, { llm, scoring, baseline, log: () => undefined });
    expect(without.lines.join("\n")).not.toContain("deep-quiz");
    t?.cleanup();

    const { env } = setUp(60);
    const withQuiz = await evalCommand(["--dry-run"], env, {
      llm,
      scoring,
      baseline: { complete: async ({ user }) => JSON.stringify({ choice: JSON.parse(/"options":(\[[^\]]*\])/.exec(user)![1]!)[0], p: 0.6 }) },
      log: () => undefined,
    });
    const text = withQuiz.lines.join("\n");
    expect(text).toContain("deep-quiz picks (30% held out)");
    expect(text).toContain("baseline + calibration");
    expect(text).toMatch(/picking at random would be \d+%/);
    // The history block: ceiling above the predictor rows, both splits, both rules.
    expect(text).toContain("CEILING");
    expect(text).toContain("repeated templates");
    expect(text).toContain("unseen templates");
    expect(text).toContain("same template -> my last answer");
    expect(text).toContain("Rule 1, Brier");
  });
});

describe("the quiz verdict machinery", () => {
  const pair = (i: number, p: number, b: number, py: boolean, by: boolean): Pair => ({ session: `r${i % 6}:risk`, p, py, held: false, b: 0.5, by, bc: b, chance: 1 / 3 });
  it("compares against the calibrated baseline, and flags when Personify doesn't beat chance", () => {
    const pairs = Array.from({ length: 36 }, (_, i) => pair(i, 0.9, 0.5, true, false));
    const k = summarizeKind("quiz", pairs, 70, null);
    expect(k.verdict).toBe("personify_better");
    expect(k.baselineCalibrated).toBeDefined();
    expect(k.beatsChance).toBe(true);
    const worse = summarizeKind("quiz", Array.from({ length: 36 }, (_, i) => pair(i, 0.9, 0.9, i % 4 === 0, i % 4 === 0)), 70, null);
    expect(worse.beatsChance).toBe(false);
    expect(renderEval({ ranAt: "x", personifyModel: "m", baselineModel: "b", kinds: [worse] } as EvalSummary).join("\n")).toContain("Personify does no better than that");
    expect(summarizeKind("quiz", pairs.slice(0, 10), 70, null).verdict).toBe("tie");
  });
});
