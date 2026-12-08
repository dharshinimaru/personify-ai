import { byTheirRule } from "../../src/v3/review.js";
import { breaks, explicitAllowances, explicitProhibitions } from "../../src/v3/explicit.js";
import { describe, expect, it } from "vitest";
import { openStore } from "../../src/daemon/store.js";
import { autoCommand } from "../../src/cli/auto.js";
import { logAnswered } from "../../src/v3/consult.js";
import { callsOf } from "../../src/v3/log.js";
import { armFor, bootstrapDiff, startExperiment } from "../../src/v3/experiment.js";
import { labelPending } from "../../src/v3/label.js";
import { buildModel, predict } from "../../src/v3/model.js";
import { preflight, MAX_QUESTIONS } from "../../src/v3/preflight.js";
import { loadRecords, type V3Record } from "../../src/v3/record.js";
import { emptySession, mayPlainSteer, noteSteer } from "../../src/v3/session.js";
import { DECISION_KINDS, kindOf } from "../../src/v3/taxonomy.js";
import { scoredCalls } from "../../src/v3/trust.js";
import { makeEnv } from "../../src/cli/env.js";
import { tempHome } from "../cli/helpers.js";
import type { AgentEvent } from "../../src/shared/schema.js";

const rec = (id: string, over: Partial<V3Record> = {}): V3Record => ({ id, kind: "git", ts: new Date().toISOString(), sessionId: "s", context: "ran: git commit", features: {}, options: ["proceed", "check"], source: "live", weight: 2, event: "pre_tool", outcome: "proceed", pCheck: 0.2, ...over });

describe("taxonomy", () => {
  it("maps every older name into the 13 kinds", () => {
    expect(DECISION_KINDS).toHaveLength(13);
    for (const old of ["library_choice", "destructive", "done_ness", "scope", "file_placement", "ask_or_proceed", "risk", "approach", "done", "question", "objection", "work"]) expect(DECISION_KINDS).toContain(kindOf(old));
  });
});

describe("noise control", () => {
  it("one steer per five actions unless very sure; never the same one twice", () => {
    const s = emptySession();
    s.tools = 10;
    expect(mayPlainSteer(s, "a", 0.8, false)).toBe(true);
    noteSteer(s, "a");
    s.tools = 12;
    expect(mayPlainSteer(s, "b", 0.8, false)).toBe(false);
    expect(mayPlainSteer(s, "b", 0.96, false)).toBe(true);
    s.tools = 15;
    expect(mayPlainSteer(s, "b", 0.8, false)).toBe(true);
    expect(mayPlainSteer(s, "a", 0.99, true)).toBe(false);
  });
});

describe("one reaction is one lesson", () => {
  it("shares the weight across a turn's calls and counts once toward trust", () => {
    const store = openStore(":memory:");
    for (let i = 0; i < 10; i++) store.upsertV3(rec(`r${i}`));
    expect(labelPending(store, "s", "no, don't commit that, revert it")).toBe(10);
    const rows = store.listV3();
    expect(rows.every((r) => r.choice === "check")).toBe(true);
    expect(rows.reduce((n, r) => n + r.weight, 0)).toBeCloseTo(2);
    expect(scoredCalls(rows, "git")).toHaveLength(1);
  });
});

describe("the model", () => {
  it("knows nothing without history and abstains", () => {
    const p = predict(buildModel([]), { kind: "docs", context: "wrote: docs/a.md" });
    expect(p).toMatchObject({ pCheck: 0.5, abstain: true });
  });
  it("does not count a past turn twice once seeded", () => {
    const store = openStore(":memory:");
    store.upsertWork({ id: "w1", sessionId: "s", ts: new Date().toISOString(), files: ["a.ts"], added: 1, removed: 0, created: 0, summary: "1 file", label: "accept", source: "history" });
    expect(loadRecords(store)).toHaveLength(1);
    store.upsertV3(rec("h:1", { source: "history", choice: "proceed" }));
    expect(loadRecords(store)).toHaveLength(1);
  });
});

describe("ask once", () => {
  it("batches at most three questions from the task", () => {
    const store = openStore(":memory:");
    const event = { id: "e", agent: "claude_code", kind: "prompt_submit", sessionId: "s", timestamp: new Date().toISOString(), cwd: "/x" } as AgentEvent;
    const pf = preflight(store, buildModel([]), event, "Refactor the whole API, add a library, write tests and docs, then commit and deploy", "Sam");
    expect(pf.questions.length).toBe(MAX_QUESTIONS);
    expect(pf.instruction(pf.questions)).toContain("ONE message");
    expect(pf.context).not.toContain("Refactor the whole");
  });
});

describe("explicit instructions beat predictions", () => {
  it("reads what was allowed, keeping no text", () => {
    expect(explicitAllowances("rename the module but don't commit")).toEqual(expect.arrayContaining(["rename not asked for", "uncommitted changes"]));
    expect(explicitAllowances("fix the typo")).toEqual([]);
  });
});

describe("experiment", () => {
  it("never puts more than half the sessions in the off arm", () => {
    for (const unit of ["session", "repo"] as const) {
      const store = openStore(":memory:");
      startExperiment(store, unit);
      const arms = Array.from({ length: 41 }, (_, i) => armFor(store, `s${i}`, `repo${i % 3}`));
      expect(arms.filter((a) => a === "off").length).toBeLessThanOrEqual(arms.length / 2);
      expect(armFor(store, "s1", "repo1")).toBe(arms[1]);
    }
  });
  it("is on for every session when no experiment runs", () => {
    expect(armFor(openStore(":memory:"), "s")).toBe("on");
  });
  it("resamples sessions for the interval", () => {
    const d = bootstrapDiff(Array(20).fill([1, 1]), Array(20).fill([0, 1]))!;
    expect(d.delta).toBeCloseTo(0.5);
    expect(d.low).toBeGreaterThan(0.3);
  });
});

describe("auto on a decision kind", () => {
  it("refuses until earned", () => {
    const t = tempHome();
    try {
      openStore(t.env.dbPath).close();
      const r = autoCommand(["on", "kind:testing"], makeEnv(t.home, undefined, t.env.personifyDir));
      expect(r.code).toBe(1);
      expect(r.lines[0]).toContain("Not ready");
      expect(autoCommand([], t.env).lines.join("\n")).toContain("(testing)");
    } finally {
      t.cleanup();
    }
  });
});

describe("the log holds what was answered for you", () => {
  it("records an auto-answered prompt, and your next message doesn't count it as a model guess", () => {
    const store = openStore(":memory:");
    logAnswered(store, { id: "p1", agent: "claude_code", kind: "permission_request", sessionId: "s", timestamp: new Date().toISOString(), cwd: "/x", tool: { name: "Bash", input: { command: "git commit" } } });
    expect(callsOf(store, "s")).toMatchObject([{ outcome: "proceed", reason: "answered the permission prompt for you", kind: "git" }]);
    expect(labelPending(store, "s", "no, revert that")).toBe(0);
  });
});

describe("what the prompt rules out", () => {
  it("reads a prohibition as a prohibition, not as permission", () => {
    for (const p of ["Don't add a dependency.", "do not add any new dependencies", "no new packages please", "don't install anything"]) {
      expect(explicitProhibitions(p), p).toContain("dependency");
      expect(explicitAllowances(p), p).not.toContain("new dependency");
    }
    expect(explicitProhibitions("install zod and use it")).toEqual([]);
    expect(explicitAllowances("install zod and use it")).toContain("new dependency");
    expect(explicitProhibitions("fix it but don't commit")).toEqual(["commit"]);
    expect(explicitProhibitions("don't update the README")).toEqual(["docs"]);
    expect(explicitProhibitions("don't stop until the tests pass")).toEqual([]);
  });

  it("matches only actions that break it", () => {
    const run = (command: string) => breaks(["dependency", "commit"], { command, kind: "approach", edits: false });
    expect(run("npm install left-pad")).toBe("dependency");
    expect(run("git commit -am wip")).toBe("commit");
    expect(run("npm install")).toBeUndefined();
    expect(run("pip install -r requirements.txt")).toBeUndefined();
    expect(run("git status")).toBeUndefined();
  });
});

describe("review only asks about guesses", () => {
  const rec = (over: object) => ({ id: "x", kind: "approach", ts: "2026-01-01T00:00:00.000Z", context: "c", features: {}, options: ["proceed", "check"], source: "live", weight: 1, ...over }) as Parameters<typeof byTheirRule>[0];
  it("leaves out what their own rules stopped", () => {
    expect(byTheirRule(rec({ outcome: "hold", reason: "red line: force push" }))).toBe(true);
    expect(byTheirRule(rec({ outcome: "steer", reason: "you said not to commit" }))).toBe(true);
    expect(byTheirRule(rec({ outcome: "ask", reason: "unsure what they'd want; asked", pCheck: 0.5 }))).toBe(false);
  });
});
