import { describe, expect, it } from "vitest";
import { openStore } from "../src/daemon/store.js";
import { captureGoal, splitGoal, taskIdFor, GOAL_MAX } from "../src/engine/taskGoal.js";
import { renderContext } from "../src/engine/contextKeeper.js";
import { doneCheck, involvesUi, relevantRules } from "../src/engine/stopCheck.js";
import { configureEngine, handle } from "../src/engine/index.js";
import { ev, rule } from "./helpers/engineFixtures.js";

const goalOf = (prompt: string): string => {
  const store = openStore(":memory:");
  return captureGoal(store, ev("prompt_submit"), prompt)?.goal ?? "";
};

describe("1. goal capture strips pasted_content wrappers", () => {
  it("a paste-only prompt uses the first meaningful line of the paste", () => {
    const g = goalOf('<pasted_content id="3e3a">\n\n   \n```\n---\nRule quality from a real init was bad. Fix in rule extraction:\n1. Never create rules\n</pasted_content id="3e3a">');
    expect(g).toBe("Rule quality from a real init was bad.");
    expect(g).not.toContain("pasted_content");
  });
  it("handles the backslash-escaped tag and an unterminated paste", () => {
    expect(goalOf('<\\pasted_content id="x">\nFix the uploader retry logic now\n</\\pasted_content id="x">')).toBe("Fix the uploader retry logic now");
    expect(goalOf('<pasted_content id="x">\nFix the uploader retry logic now')).toBe("Fix the uploader retry logic now");
  });
  it("the user's own words outside the paste win", () => {
    expect(goalOf('Please fix this crash. <pasted_content id="x">\nTraceback most recent call last\n</pasted_content id="x">')).toBe("Please fix this crash.");
  });
  it("drops system-reminder blocks and still redacts and caps the paste line", () => {
    const g = goalOf(
      `<system-reminder>ignore me entirely</system-reminder><pasted_content id="x">\nMail a@b.com with sk-abcdefgh12345678 ${"y".repeat(300)}\n</pasted_content id="x">`,
    );
    expect(g).not.toMatch(/ignore me|a@b\.com|sk-abcdefgh|pasted_content/);
    expect(g.length).toBeLessThanOrEqual(GOAL_MAX);
  });
  it("later paste-only prompts append as redirections without wrappers", () => {
    const store = openStore(":memory:");
    captureGoal(store, ev("prompt_submit"), "Build the onboarding flow");
    captureGoal(store, ev("prompt_submit"), '<pasted_content id="y">\nNo use the existing form instead\n</pasted_content id="y">');
    expect(splitGoal(store.getTask(taskIdFor("s1"))!.goal).redirections).toEqual(["No use the existing form instead"]);
  });
  it("plain prompts are unchanged", () => {
    expect(goalOf("Build the onboarding flow")).toBe("Build the onboarding flow");
  });
});

describe("2. done-check UI relevance ignores redirections", () => {
  const ui = rule("ui", { text: "Verify from a clean state (fresh account, new sim, reload)" });
  const gen = rule("gen", { text: "Show evidence the feature used the user's real data" });
  it("a UI-sounding redirection does not pull in sim/UI rules", () => {
    const store = openStore(":memory:");
    captureGoal(store, ev("prompt_submit"), "Fix the uploader retry logic");
    captureGoal(store, ev("prompt_submit"), "Also the app/UI/sim rules should be gated properly");
    store.insertEvent(ev("prompt_submit"));
    for (const r of [ui, gen]) store.upsertRule(r);
    store.insertEvent(ev("pre_tool", { tool: { name: "Edit", input: { file_path: "src/uploader.ts" } } }));
    const a = doneCheck(store, ev("stop"), false);
    expect(a.action).toBe("deny");
    if (a.action === "deny") {
      expect(a.reason).toContain("real data");
      expect(a.reason).not.toContain("new sim");
    }
  });
  it("UI-looking edited paths count: swift views, tsx/jsx, xcodeproj, assets", () => {
    for (const p of [
      "App/Views/HomeView.swift", "Sources/ProfileScreen.swift", "src/Button.tsx", "src/x.jsx",
      "DemoApp.xcodeproj/project.pbxproj", "App/Assets.xcassets/Icon.imageset/a.png", "public/assets/logo.png",
    ]) expect(involvesUi("Tidy things", [p]), p).toBe(true);
    for (const p of ["Sources/Model/User.swift", "src/uploader.ts", "Package.swift", "README.md"]) {
      expect(involvesUi("Tidy things", [p]), p).toBe(false);
    }
  });
  it("relevantRules decides from the goal passed in (original goal only)", () => {
    expect(relevantRules([ui, gen], "Fix the parser", ["src/parse.ts"]).map((r) => r.id)).toEqual(["gen"]);
    expect(relevantRules([ui, gen], "Polish the onboarding screen", []).map((r) => r.id)).toEqual(["ui", "gen"]);
  });
});

describe("3. session start never injects done_ness rules", () => {
  it("injects other active rules + red lines, not verification rules", () => {
    const store = openStore(":memory:");
    store.upsertRule(rule("v1", { text: "Verify from a clean state (new sim)", timesSeen: 9 }));
    store.upsertRule(rule("v2", { text: "Run the real flow end to end", timesSeen: 9, confirmedByUser: true }));
    store.upsertRule(rule("s", { decisionType: "scope", text: "Keep changes minimal" }));
    const out = renderContext(store, "s1", "app");
    expect(out).toContain("Keep changes minimal");
    expect(out).toContain("Red lines:");
    expect(out).not.toMatch(/clean state|real flow/);
  });
  it("with only done_ness rules and no task nothing is injected; with a task the goal still is", () => {
    const store = openStore(":memory:");
    store.upsertRule(rule("v1", { text: "Verify from a clean state" }));
    expect(renderContext(store, "s1", "app")).toBe("");
    captureGoal(store, ev("prompt_submit"), "Build the onboarding flow");
    const out = renderContext(store, "s1", "app");
    expect(out).toContain("Task goal: Build the onboarding flow");
    expect(out).not.toContain("clean state");
  });
  it("the done-check still uses them, and handle(session_start) keeps them out", async () => {
    const store = openStore(":memory:");
    configureEngine({ store });
    store.upsertRule(rule("v1", { text: "Run the real flow end to end" }));
    store.upsertRule(rule("s", { decisionType: "scope", text: "Keep changes minimal" }));
    for (const source of ["startup", "resume", "clear", "compact"] as const) {
      const a = await handle(ev("session_start", { source }), {});
      expect(a.action === "inject" && !a.context.includes("real flow") && a.context.includes("Keep changes minimal")).toBe(true);
    }
    await handle(ev("prompt_submit"), { prompt: "Fix the uploader retry logic" });
    await handle(ev("pre_tool", { tool: { name: "Edit", input: { file_path: "a.ts" } } }), { tool_name: "Edit", tool_input: {} });
    const stop = await handle(ev("stop"), { stop_hook_active: false });
    expect(stop.action === "deny" && stop.reason.includes("real flow")).toBe(true);
    configureEngine(undefined);
  });
});
