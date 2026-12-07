import { describe, it, expect } from "vitest";
import { openStore } from "../src/daemon/store.js";
import { buildChecklist, doneCheck } from "../src/engine/stopCheck.js";
import { captureGoal } from "../src/engine/taskGoal.js";
import { ev, rule } from "./helpers/engineFixtures.js";

function setup(rules = [rule("v1", { text: "Run the real flow end to end" }), rule("v2", { text: "Verify from a clean state" })]) {
  const store = openStore(":memory:");
  captureGoal(store, ev("prompt_submit"), "Build the onboarding flow");
  for (const r of rules) store.upsertRule(r);
  store.insertEvent(ev("pre_tool", { tool: { name: "Edit", input: { file_path: "src/a.ts" } } })); // the turn did real work
  return store;
}

describe("done check on stop", () => {
  it("blocks once with a checklist from the goal and done_ness rules", () => {
    const store = setup();
    const a = doneCheck(store, ev("stop"), false);
    expect(a.action).toBe("deny");
    if (a.action !== "deny") return;
    expect(a.reason).toContain("Build the onboarding flow");
    expect(a.reason).toContain("1. Run the real flow end to end");
    expect(a.reason).toContain("2. Verify from a clean state");
    expect(a.reason.length).toBeLessThanOrEqual(700);
  });

  it("never blocks when stop_hook_active is true", () => {
    expect(doneCheck(setup(), ev("stop"), true)).toEqual({ action: "allow" });
  });

  it("allows when there is no task or no done_ness rules", () => {
    expect(doneCheck(openStore(":memory:"), ev("stop"), false)).toEqual({ action: "allow" });
    expect(doneCheck(setup([]), ev("stop"), false)).toEqual({ action: "allow" });
    const other = setup([rule("x", { decisionType: "scope" })]);
    expect(doneCheck(other, ev("stop"), false)).toEqual({ action: "allow" });
  });

  it("ignores inactive and other-repo done_ness rules", () => {
    const store = setup([
      rule("off", { active: false }),
      rule("else", { scope: { kind: "repo", repo: "elsewhere" } }),
    ]);
    expect(doneCheck(store, ev("stop"), false)).toEqual({ action: "allow" });
  });

  it("caps the checklist at 4 rules and keeps it short", () => {
    const rules = Array.from({ length: 8 }, (_, i) => rule(`r${i}`, { text: "x".repeat(300), timesSeen: i }));
    const text = buildChecklist("Goal here", rules.slice(0, 4));
    expect(text.length).toBeLessThanOrEqual(700);
    const store = setup(rules);
    const a = doneCheck(store, ev("stop"), false);
    expect(a.action === "deny" && (a.reason.match(/^\d\. /gm) ?? []).length <= 4).toBe(true);
  });
});
