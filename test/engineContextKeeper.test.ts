import { describe, it, expect } from "vitest";
import { openStore } from "../src/daemon/store.js";
import { EngineContextKeeper, MAX_LINES, renderContext } from "../src/engine/contextKeeper.js";
import { captureGoal } from "../src/engine/taskGoal.js";
import type { UserSettings } from "../src/shared/schema.js";
import { ev, rule } from "./helpers/engineFixtures.js";

const settings = (redLines: UserSettings["redLines"]): UserSettings => ({
  userId: "local",
  confidenceThreshold: 0.9,
  preferAskOverGuess: true,
  redLines,
  escalation: { desktop: true },
  shareAnonymousDecisions: false,
  includedRepos: [],
});

describe("context keeper render", () => {
  it("renders goal, top active rules and red lines", async () => {
    const store = openStore(":memory:");
    captureGoal(store, ev("prompt_submit"), "Build the onboarding flow");
    captureGoal(store, ev("prompt_submit"), "No use the existing form");
    store.upsertRule(rule("a", { decisionType: "ask_or_proceed", text: "Verify end to end", timesSeen: 5 }));
    store.upsertRule(rule("b", { decisionType: "ask_or_proceed", text: "Never add deps", decisionType: "library_choice", timesSeen: 9 }));
    store.saveSettings(settings([{ kind: "action", action: "force_push" }, { kind: "path", glob: "infra/**" }]));
    const out = await new EngineContextKeeper(store).render("s1", "app");
    expect(out).toContain("Task goal: Build the onboarding flow");
    expect(out).toContain("Redirected: No use the existing form");
    expect(out.indexOf("Never add deps")).toBeLessThan(out.indexOf("Verify end to end")); // by timesSeen
    expect(out).toMatch(/credentials/);
    expect(out).toContain("Never force push.");
    expect(out).toContain("infra/**");
    expect(out.split("\n").length).toBeLessThanOrEqual(MAX_LINES);
  });

  it("never exceeds its line budget and caps rules at 5", () => {
    const store = openStore(":memory:");
    captureGoal(store, ev("prompt_submit"), "Goal here now");
    for (let i = 0; i < 4; i++) captureGoal(store, ev("prompt_submit"), `Redirect number ${i} please`);
    for (let i = 0; i < 12; i++) store.upsertRule(rule(`r${i}`, { decisionType: "ask_or_proceed", text: `rule text ${i}`, timesSeen: i }));
    store.saveSettings(
      settings(["delete_files", "force_push", "rewrite_history", "db_migration", "add_dependency"].map((action) => ({ kind: "action", action }) as never)),
    );
    const lines = renderContext(store, "s1", "app").split("\n");
    expect(lines.length).toBeLessThanOrEqual(MAX_LINES);
    expect(lines.filter((l) => l.startsWith("- rule text")).length).toBe(5);
  });

  it("skips inactive and other-repo rules", () => {
    const store = openStore(":memory:");
    store.upsertRule(rule("off", { decisionType: "ask_or_proceed", text: "inactive one", active: false }));
    store.upsertRule(rule("other", { decisionType: "ask_or_proceed", text: "other repo one", scope: { kind: "repo", repo: "elsewhere" } }));
    store.upsertRule(rule("mine", { decisionType: "ask_or_proceed", text: "same repo one", scope: { kind: "repo", repo: "app" } }));
    const out = renderContext(store, "s1", "app");
    expect(out).toContain("same repo one");
    expect(out).not.toContain("inactive one");
    expect(out).not.toContain("other repo one");
  });

  it("injects nothing when there is no task and no rules", async () => {
    const store = openStore(":memory:");
    expect(await new EngineContextKeeper(store).render("s1", "app")).toBe("");
  });

  it("rules-only for a fresh session, and snapshot is a harmless no-op", async () => {
    const store = openStore(":memory:");
    store.upsertRule(rule("a", { decisionType: "ask_or_proceed", text: "Verify end to end" }));
    const keeper = new EngineContextKeeper(store);
    await expect(keeper.snapshot("s1")).resolves.toBeUndefined();
    const out = await keeper.render("s1", "app");
    expect(out).toContain("Verify end to end");
    expect(out).not.toContain("Task goal");
  });
});

describe("judge instruction", () => {
  it("is two lines, comes before the red lines, and survives a full context", () => {
    const store = openStore(":memory:");
    captureGoal(store, ev("prompt_submit"), "Goal here now");
    for (let i = 0; i < 12; i++) store.upsertRule(rule(`r${i}`, { decisionType: "ask_or_proceed", text: `rule text ${i}`, timesSeen: i }));
    const lines = renderContext(store, "s1", "app").split("\n");
    const at = lines.findIndex((l) => l.includes("`judge`"));
    expect(at).toBeGreaterThan(0);
    expect(lines[at + 1]).toContain("act = go ahead");
    expect(lines.indexOf("Red lines:")).toBe(at + 2);
  });
});
