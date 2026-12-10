import { afterEach, describe, expect, it } from "vitest";
import { configureEngine } from "../../src/engine/index.js";
import { behaviourMode } from "../../src/engine/behaviour/ledger.js";
import { neverAnswerReason, questionCategory, questionFromText, questionsFromTool } from "../../src/engine/behaviour/question.js";
import { neverAutoReason } from "../../src/daemon/autoAnswer.js";
import { normalizeClaudeCode } from "../../src/daemon/normalize/claudeCode.js";
import type { Decision } from "../../src/shared/schema.js";
import { chooser, rig, stop, type Rig } from "./helpers.js";

afterEach(() => configureEngine(undefined));

const ask = (question: string, options: string[], multiSelect = false) => ({
  tool_name: "AskUserQuestion",
  tool_input: { questions: [{ question, header: "h", multiSelect, options: options.map((label) => ({ label })) }] },
});
const LIB = ask("Which date library should this use?", ["date-fns (Recommended)", "moment"]);

const past = (i: number, chosen: string, type: Decision["type"] = "library_choice"): Decision => ({
  id: `h${i}`,
  userId: "local",
  timestamp: "2026-01-01T00:00:00.000Z",
  source: "history",
  type,
  context: { stack: [], phase: "unknown" },
  options: ["date-fns", "moment"],
  proposed: "date-fns",
  chosen,
  signal: chosen === "date-fns" ? "accept" : "answer",
  outcome: { status: "kept" },
});

function withHistory(p = 0.99): Rig {
  const r = rig({ scoring: chooser(0, p) });
  for (let i = 0; i < 20; i++) r.store.upsertDecision(past(i, "date-fns"));
  return r;
}
const questions = (r: Rig) => r.records().filter((x) => x.behaviour === "question");

describe("questions that always stay with the user", () => {
  const q = (text: string) => questionsFromTool(ask(text, ["yes", "no"]).tool_input)[0]!;
  it.each([
    ["Should the old build folder be deleted?", "destructive"],
    ["Use the paid tier of the API?", "money"],
    ["Should I email the summary to the team?", "message"],
    ["Deploy this to production now?", "external"],
    ["Should I also add a settings page?", "adds_scope"],
    ["Want me to build the export feature?", "adds_scope"],
    ["Where is the API token stored?", "credentials"],
  ])("%s", (text, why) => {
    expect(neverAnswerReason(q(text))).toBe(why);
  });

  it("treats a dependency question as a red line when the user set one", () => {
    expect(neverAnswerReason(questionsFromTool(LIB.tool_input)[0]!, [{ kind: "action", action: "add_dependency" }])).toBe("red_line:add_dependency");
  });

  it("lets an ordinary choice through, and replaces the blanket rule in the permission gate", () => {
    const parsed = questionsFromTool(LIB.tool_input)[0]!;
    expect(parsed).toMatchObject({ options: ["date-fns", "moment"], proposed: "date-fns" });
    expect(neverAnswerReason(parsed)).toBeNull();
    expect(questionCategory(parsed)).toBe("library_choice");
    const event = normalizeClaudeCode("PermissionRequest", { session_id: "s", cwd: "/w", ...LIB })!;
    expect(neverAutoReason(event, "ask_or_proceed", [], LIB.tool_input)).toBeNull();
    const bad = ask("Delete the old module or keep it?", ["Delete it", "Keep it"]);
    const badEvent = normalizeClaudeCode("PermissionRequest", { session_id: "s", cwd: "/w", ...bad })!;
    expect(neverAutoReason(badEvent, "ask_or_proceed", [], bad.tool_input)).toBe("question:destructive");
  });

  it("reads a plain-text go-ahead question, and ignores an open one", () => {
    expect(questionFromText("Tests pass.\n\nShould I proceed?")).toMatchObject({ options: ["yes", "no"], proposed: "yes" });
    expect(questionFromText("What did you have in mind?")).toBeNull();
  });
});

describe("AskUserQuestion", () => {
  it("in shadow, predicts, leaves it to the user, queues it, and learns the real answer", async () => {
    const r = withHistory();
    expect(await r.send("PreToolUse", LIB)).toBeNull();
    expect(questions(r)).toMatchObject([{ category: "library_choice", choice: "date-fns", outcome: "pending" }]);
    expect(questions(r)[0]!.p).toBeGreaterThan(0.9);
    expect(r.store.listInbox({ status: "open" })).toMatchObject([{ kind: "question" }]);

    await r.send("PostToolUse", { ...LIB, tool_response: { answers: { "Which date library should this use?": "moment" } } });
    expect(questions(r)[0]).toMatchObject({ outcome: "rejected", answer: "moment" });
    expect(r.store.listInbox({ status: "open" })).toEqual([]);
  });

  it("on auto, denies the tool with the answer and the evidence", async () => {
    const r = withHistory();
    r.on("question:library_choice");
    const out = await r.send("PreToolUse", LIB);
    expect(out!.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out!.hookSpecificOutput.permissionDecisionReason).toMatch(/^Personify: answering as Sam: date-fns\. Sam chose "date-fns" in 20 of 20 similar cases/);
    expect(r.store.listInbox({ status: "open" })).toEqual([]);
    // Asked again in the same turn: that one is the user's.
    expect(await r.send("PreToolUse", LIB)).toBeNull();
  });

  it("trusts each category on its own", async () => {
    const r = withHistory();
    r.on("question:scope");
    r.on("question:file_placement");
    expect(await r.send("PreToolUse", LIB)).toBeNull();
  });

  it("abstains below the threshold", async () => {
    const r = rig({ scoring: chooser(1, 0.99) }); // model disagrees with history
    for (let i = 0; i < 6; i++) r.store.upsertDecision(past(i, "date-fns"));
    r.on("question:library_choice");
    expect(await r.send("PreToolUse", LIB)).toBeNull();
  });

  it("abstains on multi-select and without any past answers", async () => {
    const multi = withHistory();
    multi.on("question:library_choice");
    expect(await multi.send("PreToolUse", ask("Which date library should this use?", ["date-fns", "moment"], true))).toBeNull();
    configureEngine(undefined);

    const none = rig({ scoring: chooser(0) });
    none.on("question:library_choice");
    expect(await none.send("PreToolUse", LIB)).toBeNull();
  });

  it("never answers what must stay with the user, even when on", async () => {
    const r = withHistory();
    for (const c of ["library_choice", "scope", "file_placement", "ask_or_proceed"]) r.on(`question:${c}`);
    expect(await r.send("PreToolUse", ask("Deploy to production?", ["yes", "no"]))).toBeNull();
    expect(questions(r)).toEqual([]);
    expect(r.store.listInbox({ status: "open" })).toHaveLength(1);
  });

  it("fails open when the model fails", async () => {
    const r = rig({ scoring: { version: "x", score: async () => Promise.reject(new Error("down")) } });
    r.on("question:library_choice");
    expect(await r.send("PreToolUse", LIB)).toBeNull();
  });

  it("goes back to shadow when the user reverses an answer", async () => {
    const r = withHistory();
    r.on("question:library_choice");
    await r.send("PreToolUse", LIB);
    await r.send("UserPromptSubmit", { prompt: "no, revert that, use moment" });
    expect(questions(r)[0]!.outcome).toBe("undone");
    expect(behaviourMode(r.store, "question:library_choice")).toBe("shadow");
  });
});

describe("plain-text question at stop", () => {
  const goAhead = (n: number): Decision => ({ ...past(n, "yes", "ask_or_proceed"), options: [], proposed: "run the formatter", chosen: "run the formatter", signal: "accept" });

  it("in shadow, labels the guess from the reply", async () => {
    const r = rig({ scoring: chooser(0) });
    await r.send("Stop", stop("The lint errors are cosmetic. Should I proceed?"));
    await r.send("UserPromptSubmit", { prompt: "yes go ahead" });
    expect(questions(r)).toMatchObject([{ choice: "yes", answer: "yes", outcome: "accepted" }]);
  });

  it("on auto, blocks the stop so the agent continues", async () => {
    const r = rig({ scoring: chooser(0) });
    for (let i = 0; i < 20; i++) r.store.upsertDecision(goAhead(i));
    r.on("question:ask_or_proceed");
    const out = await r.send("Stop", stop("The lint errors are cosmetic. Should I proceed?"));
    expect(out).toMatchObject({ decision: "block" });
    expect(out!.reason).toContain("answering as Sam: Yes, go ahead.");
    expect(await r.send("Stop", stop("Should I proceed?", { stop_hook_active: true }))).toBeNull();
  });
});
