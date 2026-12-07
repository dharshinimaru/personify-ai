import { afterEach, describe, expect, it } from "vitest";
import { evalCommand } from "../src/cli/eval.js";
import { memoryFile } from "../src/cli/evalCore.js";
import { bootstrapDelta, EVAL_KEY, summarizeKind, type EvalSummary, type Pair } from "../src/cli/evalStats.js";
import { openStore } from "../src/daemon/store.js";
import { mayActOnWork, scoreWork, workPrior, evidenceFrom } from "../src/engine/behaviour/work.js";
import { workFromHistory } from "../src/ingest/workLabels.js";
import type { SessionHistory, Episode } from "../src/ingest/episodes.js";
import type { LlmClient } from "../src/engine/llm.js";
import type { ScoringEngine } from "../src/daemon/localScoring.js";
import { makeRepo, tempHome, writeTranscript } from "./cli/helpers.js";

let t: ReturnType<typeof tempHome> | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
});

const edit = (id: string, file: string) => ({ id, name: "Edit", input: { file_path: `/work/app/${file}`, old_string: "SECRET-CONTENT-old", new_string: "SECRET-CONTENT-new" } });
const ep = (i: number, over: Partial<Episode>): Episode => ({
  sessionId: "s1", repo: "app", cwd: "/work/app", start: `2026-03-01T10:${String(i).padStart(2, "0")}:00.000Z`, goal: "g", redirections: [],
  actions: [edit(`t${i}`, "src/api/a.ts")], asks: [], finalText: "Done.", next: "great, thanks", ...over,
});
const session = (episodes: Episode[]): SessionHistory[] => [{ sessionId: "s1", repo: "app", episodes, userTimes: [], modes: [], userEditedAfterAgent: 0 }];

describe("labels for the agent's changes", () => {
  it("is reject on a correction, edit when the user changed the file, accept when they moved on", () => {
    const records = workFromHistory(
      session([
        ep(1, {}),
        ep(2, { next: "no, undo that" }),
        ep(3, { rewritten: ["/work/app/src/api/a.ts"], next: "now add the tests" }),
        ep(4, { next: undefined }),
        ep(5, { actions: [{ id: "r", name: "Read", input: { file_path: "/work/app/x.ts" } }] }),
        ep(6, { actions: [edit("f", "src/api/b.ts")], failed: ["f"] }),
      ]),
    );
    expect(records.map((r) => r.label)).toEqual(["accept", "reject", "edit", undefined]);
    expect(records[0]).toMatchObject({ files: ["src/api/a.ts"], source: "history", live: false });
    expect(records[0]!.added).toBeGreaterThan(0);
    // Paths and sizes only.
    expect(JSON.stringify(records)).not.toContain("SECRET-CONTENT");
  });

  it("scores higher where the user sends changes back, and only holds a basis to act after three", () => {
    const records = workFromHistory(session([1, 2, 3, 4].map((i) => ep(i, { next: "revert that" }))));
    const prior = workPrior({ files: ["src/api/new.ts"] }, "app", evidenceFrom(records));
    expect(prior.worst).toMatchObject({ pattern: "src/api/*", bad: 4, n: 4 });
    expect(mayActOnWork(prior)).toBe(true);
    expect(mayActOnWork(workPrior({ files: ["docs/x.md"] }, "app", evidenceFrom(records)))).toBe(false);
    const model: ScoringEngine = { version: "t", score: async () => ({ rework: { type: "noul", p: 0.1 } }) };
    return expect(scoreWork(model, { files: ["src/api/new.ts"], added: 1, removed: 0, created: 0 }, prior)).resolves.toBeGreaterThan(0.4);
  });
});

const pair = (i: number, p: number, b: number, y = true): Pair => ({ session: `s${i % 8}`, p, py: y, held: false, b, by: y });

describe("the verdict", () => {
  it("needs the whole interval on one side, and 30 cases", () => {
    const better = Array.from({ length: 40 }, (_, i) => pair(i, 0.95, 0.5));
    expect(summarizeKind("permission", better, 100, 0.9).verdict).toBe("personify_better");
    expect(summarizeKind("permission", better.map((x) => ({ ...x, p: x.b, b: x.p })), 100, 0.9).verdict).toBe("baseline_better");
    expect(summarizeKind("permission", better.slice(0, 20), 100, 0.9)).toMatchObject({ verdict: "tie", enough: false });
    expect(summarizeKind("permission", better.map((x) => ({ ...x, b: x.p })), 100, 0.9).verdict).toBe("tie");
    expect(bootstrapDelta(better)).toEqual(bootstrapDelta(better));
  });

  it("counts acts and how often they were right, leaving held cases out", () => {
    const k = summarizeKind("work", [pair(1, 0.95, 0.95, true), pair(2, 0.95, 0.2, false), { ...pair(3, 0.99, 0.2, true), held: true }], 5, 0.2);
    expect(k.personify).toMatchObject({ acts: 2, precision: 0.5 });
    expect(k.baseline).toMatchObject({ acts: 1, precision: 1 });
  });
});

describe("the memory file", () => {
  it("holds rules, red lines and corrections from the training window only", () => {
    const text = memoryFile(
      [{ id: "r", text: "keep handlers thin", decisionType: "scope", scope: { kind: "repo", repo: "app" }, timesSeen: 2, strength: "strong", lastSeen: "2026-01-01", sourceDecisionIds: ["a"], confirmedByUser: true, active: true }],
      [{ kind: "action", action: "force_push" }],
      [],
      [ep(1, { next: "no, that's wrong: EARLY" }), ep(30, { next: "no, that's wrong: LATE" })],
      "2026-03-01T10:20:00.000Z",
    );
    expect(text).toContain("keep handlers thin (only in app)");
    expect(text).toContain("force push");
    expect(text).toContain("EARLY");
    expect(text).not.toContain("LATE");
  });
});

describe("personify eval", () => {
  function setUp() {
    t = tempHome();
    const root = makeRepo(t.home, "shop");
    for (let s = 0; s < 4; s++) {
      const lines: object[] = [];
      for (let i = 0; i < 6; i++) {
        const ts = `2026-02-0${s + 1}T10:${String(i * 5).padStart(2, "0")}:00Z`;
        const base = { sessionId: `s${s}`, cwd: root, timestamp: ts };
        lines.push({ ...base, type: "user", message: { role: "user", content: i % 3 === 2 ? "no, that's wrong, undo it" : "add the next piece" } });
        lines.push({ ...base, type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: `u${s}${i}`, name: "Edit", input: { file_path: `${root}/src/a.ts`, old_string: "x", new_string: "y" } }] } });
        lines.push({ ...base, type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } });
      }
      writeTranscript(t.env, `s${s}`, root, lines);
    }
    const store = openStore(t.env.dbPath);
    store.saveSettings({ userId: "local", confidenceThreshold: 0.9, preferAskOverGuess: true, redLines: [], escalation: { desktop: false }, shareAnonymousDecisions: false, includedRepos: [root] });
    store.close();
    return t;
  }
  const llm: LlmClient = { complete: async ({ system }) => (system.includes("memory file") ? '{"p": 0.5}' : '{"p_object": 0.2, "ruleIds": []}') };
  const scoring: ScoringEngine = { version: "t", score: async (input) => Object.fromEntries(Object.keys(input.questions).map((k) => [k, { type: "noul", p: 0.3 }])) };

  it("scores each kind, saves the summary and the work record; --dry-run saves nothing", async () => {
    const { env } = setUp();
    const dry = await evalCommand(["--dry-run"], env, { llm, scoring, log: () => undefined });
    expect(dry.code).toBe(0);
    let store = openStore(env.dbPath);
    expect(store.getKv(EVAL_KEY)).toBeUndefined();
    expect(store.listWork()).toHaveLength(0);
    store.close();

    const r = await evalCommand([], env, { llm, scoring, log: () => undefined });
    expect(r.lines.join("\n")).toContain("verdict:");
    store = openStore(env.dbPath);
    const saved = JSON.parse(store.getKv(EVAL_KEY)!) as EvalSummary;
    expect(saved.kinds.map((k) => k.kind)).toEqual(["permission", "done", "question", "work"]);
    expect(saved.kinds.find((k) => k.kind === "work")!.n).toBeGreaterThan(0);
    expect(store.listWork().length).toBe(24);
    store.close();
  });
});
