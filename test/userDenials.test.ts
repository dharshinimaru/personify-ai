import { describe, expect, it } from "vitest";
import { isUserDenial, parseTranscriptText } from "../src/ingest/claudeTranscripts.js";
import { extractDecisions, signalBreakdown } from "../src/ingest/decisions.js";
import { isPermissionDecision, priorFromDecisions } from "../src/daemon/actionPrior.js";
import { renderSignals, splitByTime } from "../src/cli/replay.js";
import type { Decision } from "../src/shared/schema.js";

const SID = "sess-denials";
const CWD = "/home/test/proj-alpha";
let n = 0;
const ts = (): string => new Date(Date.parse("2026-03-01T10:00:00Z") + ++n * 60_000).toISOString();
const base = (type: string, uuid: string, message: unknown, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ type, uuid, message, sessionId: SID, timestamp: ts(), cwd: CWD, isSidechain: false, ...extra });

const human = (uuid: string, text: string): string => base("user", uuid, { role: "user", content: text });
const agentRuns = (uuid: string, id: string, command: string): string =>
  base("assistant", uuid, { role: "assistant", content: [{ type: "text", text: "Running it." }, { type: "tool_use", id, name: "Bash", input: { command } }] });
const result = (uuid: string, id: string, content: string, isError: boolean, extra: Record<string, unknown> = {}): string =>
  base("user", uuid, { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] }, extra);

const REJECTED = "User rejected tool use. The tool use was rejected; the user said to do something else.";
const LEGACY = "The user doesn't want to proceed with this tool use. The tool use was rejected.";

const decisionsOf = (...lines: string[]): Decision[] => extractDecisions(parseTranscriptText(lines.join("\n")));
const permissionOnes = (ds: Decision[]): Decision[] => ds.filter(isPermissionDecision);

describe("isUserDenial", () => {
  it("is true for the user's own refusal text, in both wordings", () => {
    expect(isUserDenial("user-rejected", REJECTED)).toBe(true);
    expect(isUserDenial(undefined, LEGACY)).toBe(true);
    expect(isUserDenial(undefined, "The user doesn't want to take this action right now.")).toBe(true);
  });
  it("is false for rule, auto-mode and hook denials, and for ordinary results", () => {
    expect(isUserDenial("permission-rule", REJECTED)).toBe(false);
    expect(isUserDenial("automode-blocked", REJECTED)).toBe(false);
    expect(isUserDenial("automode-unavailable", REJECTED)).toBe(false);
    expect(isUserDenial("user-rejected", "Error: Agent wants credential access")).toBe(false);
    expect(isUserDenial(undefined, "Error: Permission to use Bash has been denied.")).toBe(false);
    expect(isUserDenial(undefined, "ok")).toBe(false);
  });
});

describe("history: a refusal becomes a rejection", () => {
  const goal = human("h0", "Fix the build");

  it("a denied tool result with no permissionDecision is a reject, from the user", () => {
    const ds = decisionsOf(
      goal,
      agentRuns("a1", "t1", "git push origin main"),
      result("r1", "t1", REJECTED, true, { toolDenialKind: "user-rejected" }),
    );
    const rej = permissionOnes(ds);
    expect(rej).toHaveLength(1);
    expect(rej[0]).toMatchObject({ chosen: "reject", signal: "correction", proposed: expect.stringContaining("git push") });
    expect(signalBreakdown(ds).rejected).toBe(1);
  });

  it("the older wording without toolDenialKind also counts", () => {
    const ds = decisionsOf(goal, agentRuns("a1", "t1", "npm test"), result("r1", "t1", LEGACY, true));
    expect(permissionOnes(ds)).toEqual([expect.objectContaining({ chosen: "reject" })]);
  });

  it("does not count denials that were not the user's", () => {
    const ds = decisionsOf(
      goal,
      agentRuns("a1", "t1", "rm x"),
      result("r1", "t1", REJECTED, true, { toolDenialKind: "permission-rule" }),
      agentRuns("a2", "t2", "ls"),
      result("r2", "t2", "Error: Permission for this action has been denied.", true, { toolDenialKind: "automode-blocked" }),
      agentRuns("a3", "t3", "cat k"),
      result("r3", "t3", "x", true, { permissionDecision: { decision: "reject", source: "config" } }),
    );
    expect(permissionOnes(ds).filter((d) => d.chosen === "reject")).toEqual([]);
  });

  it("a real permissionDecision still wins over the text", () => {
    const ds = decisionsOf(goal, agentRuns("a1", "t1", "ls"), result("r1", "t1", "ok", false, { permissionDecision: { decision: "accept", source: "user_temporary" } }));
    expect(permissionOnes(ds)).toEqual([expect.objectContaining({ chosen: "accept" })]);
  });

  it("Esc after a refusal is not counted twice, and a redirect is not an accept", () => {
    const ds = decisionsOf(
      goal,
      agentRuns("a1", "t1", "git push origin main"),
      result("r1", "t1", REJECTED, true, { toolDenialKind: "user-rejected" }),
      human("h1", "[Request interrupted by user for tool use]"),
      human("h2", "Use a PR instead of pushing to main"),
    );
    const b = signalBreakdown(ds);
    expect(b.rejected).toBe(1);
    expect(b.interrupted).toBe(0);
    expect(b.movedOn).toBe(0); // the next message did not become an implicit accept of the push
    expect(b.accepted).toBe(0);
  });

  it("a redirect typed straight after a refusal is not an implicit accept", () => {
    const ds = decisionsOf(
      goal,
      agentRuns("a1", "t1", "git push origin main"),
      result("r1", "t1", REJECTED, true, { toolDenialKind: "user-rejected" }),
      human("h1", "<pasted_content id=\"x\">Do this other thing instead</pasted_content>"),
    );
    const b = signalBreakdown(ds);
    expect(b.rejected).toBe(1);
    expect(b.movedOn).toBe(0);
  });

  it("Esc at a permission prompt with no refusal result still counts as a reject of that action", () => {
    const ds = decisionsOf(goal, agentRuns("a1", "t1", "git push origin main"), human("h1", "[Request interrupted by user for tool use]"));
    expect(permissionOnes(ds)).toEqual([expect.objectContaining({ chosen: "reject", proposed: expect.stringContaining("git push") })]);
  });

  it("a plain interrupt (no tool-use refusal) stays an interrupt, not a refusal", () => {
    const ds = decisionsOf(goal, agentRuns("a1", "t1", "sleep 100"), human("h1", "[Request interrupted by user]"));
    const b = signalBreakdown(ds);
    expect(b.interrupted).toBe(1);
    expect(b.rejected).toBe(0);
  });

  it("an action that ran, followed by a new pasted instruction, stays a moved-on accept", () => {
    const ds = decisionsOf(
      goal,
      agentRuns("a1", "t1", "npm test"),
      result("r1", "t1", "all passed", false),
      human("h1", "<pasted_content id=\"x\">Now do the next task</pasted_content>"),
    );
    const b = signalBreakdown(ds);
    expect(b).toMatchObject({ movedOn: 1, movedOnWithInstruction: 1, rejected: 0 });
  });

  it("a later action after the refusal is judged on its own", () => {
    const ds = decisionsOf(
      goal,
      agentRuns("a1", "t1", "git push origin main"),
      result("r1", "t1", REJECTED, true, { toolDenialKind: "user-rejected" }),
      agentRuns("a2", "t2", "git push origin my-branch"),
      result("r2", "t2", "ok", false),
      human("h1", "<pasted_content id=\"x\">Great, now the next thing</pasted_content>"),
    );
    const b = signalBreakdown(ds);
    expect(b.rejected).toBe(1);
    expect(b.movedOn).toBe(1); // the second push ran and the user carried on
  });
});

describe("refusals reach promotion, replay and the prior", () => {
  const goal = human("h0", "Fix the build");
  const history = (): Decision[] =>
    decisionsOf(
      goal,
      ...Array.from({ length: 6 }, (_, i) => [agentRuns(`a${i}`, `t${i}`, "git status"), result(`r${i}`, `t${i}`, "ok", false, { permissionDecision: { decision: "accept", source: "user_temporary" } })]).flat(),
      agentRuns("ap", "tp", "git push origin main"),
      result("rp", "tp", REJECTED, true, { toolDenialKind: "user-rejected" }),
    );

  it("a refusal is a permission decision the time split and replay use", () => {
    const ds = history();
    expect(ds.filter((d) => d.chosen === "reject")).toHaveLength(1);
    const { replay, source } = splitByTime(ds);
    expect([...source, ...replay].filter((d) => d.chosen === "reject")).toHaveLength(1);
  });

  it("the per-action prior counts it, so a refused action stops looking safe", () => {
    const prior = priorFromDecisions(history());
    expect(prior.stats("Bash:git status")).toMatchObject({ approved: 6, rejected: 0 });
    expect(prior.stats("Bash:git push")).toMatchObject({ approved: 0, rejected: 1 });
    expect(prior.blend("Bash:git push", 0.99)).toBeLessThan(0.99);
  });

  it("renders the breakdown, noting when moved-on messages are not refusals", () => {
    const line = renderSignals({ accepted: 333, rejected: 4, interrupted: 5, answered: 19, corrected: 11, movedOn: 63, movedOnWithInstruction: 63, other: 0 });
    expect(line).toContain("333 accepted");
    expect(line).toContain("4 refused");
    expect(line).toContain("63 moved on after the action ran");
    expect(line).toContain("not counted as refusals");
  });
});
