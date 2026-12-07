import { describe, it, expect } from "vitest";
import { openStore } from "../src/daemon/store.js";
import { captureGoal, splitGoal, taskIdFor, GOAL_MAX, MAX_REDIRECTIONS } from "../src/engine/taskGoal.js";
import { ev } from "./helpers/engineFixtures.js";

describe("captureGoal", () => {
  it("creates a task from the first prompt with a redacted, capped goal", () => {
    const store = openStore(":memory:");
    const prompt =
      "Add retry logic to the uploader, email me at a@b.com with key sk-abcdefgh12345678. More detail follows here.\n```ts\nconst SECRET_CODE = 1\n```";
    const t = captureGoal(store, ev("prompt_submit"), prompt)!;
    expect(t.id).toBe(taskIdFor("s1"));
    expect(store.getTask(t.id)?.goal).toBe(t.goal);
    expect(t.goal.length).toBeLessThanOrEqual(GOAL_MAX);
    expect(t.goal).toContain("retry");
    expect(t.goal).not.toMatch(/a@b\.com|sk-abcdefgh|SECRET_CODE/);
    expect(t.confirmedByUser).toBe(false);
  });

  it("never stores a long prompt verbatim", () => {
    const store = openStore(":memory:");
    const long = "do the thing " + "x".repeat(500);
    const t = captureGoal(store, ev("prompt_submit"), long)!;
    expect(t.goal.length).toBeLessThanOrEqual(GOAL_MAX);
  });

  it("appends later prompts as redirections, keeping the first goal and the last few", () => {
    const store = openStore(":memory:");
    captureGoal(store, ev("prompt_submit"), "Build the onboarding flow");
    for (const r of ["No use the existing form", "Also match the reference", "Skip the animations please", "Actually keep animations"]) {
      captureGoal(store, ev("prompt_submit"), r);
    }
    const { goal, redirections } = splitGoal(store.getTask(taskIdFor("s1"))!.goal);
    expect(goal).toBe("Build the onboarding flow");
    expect(redirections).toHaveLength(MAX_REDIRECTIONS);
    expect(redirections[0]).toBe("Also match the reference");
    expect(redirections.at(-1)).toBe("Actually keep animations");
  });

  it("ignores trivial acknowledgements, repeats, empty and non-string prompts", () => {
    const store = openStore(":memory:");
    captureGoal(store, ev("prompt_submit"), "Build the onboarding flow");
    captureGoal(store, ev("prompt_submit"), "yes");
    captureGoal(store, ev("prompt_submit"), "continue please");
    captureGoal(store, ev("prompt_submit"), "No use the existing form");
    captureGoal(store, ev("prompt_submit"), "No use the existing form");
    expect(captureGoal(store, ev("prompt_submit", { sessionId: "s2" }), "   ")).toBeUndefined();
    expect(captureGoal(store, ev("prompt_submit", { sessionId: "s2" }), 42)).toBeUndefined();
    expect(store.getTask(taskIdFor("s2"))).toBeUndefined();
    expect(splitGoal(store.getTask(taskIdFor("s1"))!.goal).redirections).toEqual(["No use the existing form"]);
  });

  it("keeps sessions separate", () => {
    const store = openStore(":memory:");
    captureGoal(store, ev("prompt_submit", { sessionId: "a" }), "Goal for A here");
    captureGoal(store, ev("prompt_submit", { sessionId: "b" }), "Goal for B here");
    expect(store.getTask(taskIdFor("a"))!.goal).toContain("A");
    expect(store.getTask(taskIdFor("b"))!.goal).toContain("B");
  });
});
