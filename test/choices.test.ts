import { describe, expect, it } from "vitest";
import { choicePoints, classifyReaction, classifyTurn, countChoices, distinctTurns } from "../src/cli/choices.js";
import type { Episode, SessionHistory } from "../src/ingest/episodes.js";

const ep = (o: Partial<Episode> = {}): Episode => ({ sessionId: "s1", repo: "r", cwd: "/w/r", start: "2026-11-01T00:00:00Z", goal: "g", redirections: [], actions: [], asks: [], finalText: "", ...o });
const use = (name: string, input: Record<string, unknown>, id = Math.random().toString(36)) => ({ id, name, input });
const hist = (episodes: Episode[]): SessionHistory[] => [{ sessionId: "s1", repo: "r", episodes, userTimes: [], modes: [], userEditedAfterAgent: 0 }];

describe("choice kinds come from the agent's turn", () => {
  it("risk: a destructive command, not words inside a heredoc", () => {
    expect(classifyTurn(ep({ actions: [use("Bash", { command: "git push origin v1" })] })).map((k) => k.kind)).toContain("risk");
    const heredoc = "cat > notes.md <<'EOF'\nwe will deploy and git push later\nEOF";
    expect(classifyTurn(ep({ actions: [use("Bash", { command: heredoc })] })).map((k) => k.kind)).not.toContain("risk");
  });
  it("scope vs approach by how much changed; one turn can show several kinds", () => {
    const many = ["a/1.ts", "a/2.ts", "b/3.ts", "c/4.ts"].map((f) => use("Edit", { file_path: `/w/r/${f}`, new_string: "x" }));
    expect(classifyTurn(ep({ actions: many })).map((k) => k.kind)).toEqual(["scope"]);
    expect(classifyTurn(ep({ actions: [use("Edit", { file_path: "/w/r/a/1.ts", new_string: "x" })] })).map((k) => k.kind)).toEqual(["approach"]);
    expect(classifyTurn(ep({ actions: [...many, use("Bash", { command: "git push" })] })).map((k) => k.kind)).toEqual(["risk", "scope"]);
  });
  it("ask and done; chat-only turns make no choice", () => {
    expect(classifyTurn(ep({ finalText: "Which database should I use?" })).map((k) => k.kind)).toEqual(["ask_or_proceed"]);
    expect(classifyTurn(ep({ actions: [use("Bash", { command: "ls" })], finalText: "All done, tests passing." })).map((k) => k.kind)).toEqual(["done"]);
    expect(classifyTurn(ep({ finalText: "Sure." }))).toEqual([]);
  });
});

describe("outcomes come from the user's next message", () => {
  it("separates interrupt, correction, redirect, new instruction, accepted", () => {
    expect(classifyReaction(ep({ next: "[Request interrupted by user for tool use]" }))?.outcome).toBe("interrupt");
    expect(classifyReaction(ep({ next: "no, that's wrong, revert it" }))?.outcome).toBe("correction");
    expect(classifyReaction(ep({ next: "simpler please, keep it small" }))?.outcome).toBe("redirect");
    expect(classifyReaction(ep({ next: '<pasted_content id="x">brief</pasted_content>' }))?.outcome).toBe("new_instruction");
    expect(classifyReaction(ep({ next: "looks good, now add the readme" }))?.outcome).toBe("accepted");
  });
  it("an answered question is an answer, and the last turn has no reaction", () => {
    expect(classifyReaction(ep({ asks: [{ input: {}, answers: [{ q: "q", a: "Postgres" }] }] }))).toEqual({ outcome: "answer", wanted: "Postgres" });
    expect(classifyReaction(ep({ actions: [use("Bash", { command: "ls" })] }))).toBeUndefined();
  });
});

describe("choicePoints", () => {
  const edit = use("Edit", { file_path: "/w/r/a/1.ts", new_string: "x" });
  const history = hist([
    ep({ start: "2026-11-01T00:00:00Z", actions: [edit], next: "simpler please, keep it small" }),
    ep({ start: "2026-11-02T00:00:00Z", actions: [edit, use("Bash", { command: "git push" })], finalText: "Done, pushed.", next: "thanks" }),
    ep({ start: "2026-11-03T00:00:00Z", finalText: "Sure." , next: "ok" }),
  ]);
  const points = choicePoints(history);

  it("emits a point per kind, scores pushback, and redacts what the user wanted", () => {
    expect(points.map((p) => [p.kind, p.outcome, p.redirected])).toEqual([["approach", "redirect", true], ["risk", "accepted", false], ["approach", "accepted", false], ["done", "accepted", false]]);
    expect(points[0]!.wanted).toBe("simpler please, keep it small");
  });
  it("counts per kind and per turn", () => {
    expect(countChoices(points).find((c) => c.kind === "approach")).toMatchObject({ total: 2, byOutcome: { redirect: 1, accepted: 1 } });
    expect(distinctTurns(points)).toHaveLength(2);
  });
});
