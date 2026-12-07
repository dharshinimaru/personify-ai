import { describe, expect, it } from "vitest";
import { openStore } from "../src/daemon/store.js";
import { activitySince, isReadOnlyBash } from "../src/engine/activity.js";
import { doneCheck, involvesUi, relevantRules } from "../src/engine/stopCheck.js";
import { captureGoal, latestGoal } from "../src/engine/taskGoal.js";
import { configureEngine, handle } from "../src/engine/index.js";
import { ev, rule } from "./helpers/engineFixtures.js";

const tool = (name: string, input: Record<string, unknown>, kind: "pre_tool" | "post_tool" = "pre_tool") => ev(kind, { tool: { name, input } });
const bash = (command: string) => tool("Bash", { command });

describe("isReadOnlyBash", () => {
  it("recognizes read-only commands", () => {
    for (const c of [
      "git status", "git log --oneline", "git diff", "git branch", "git branch -a", "ls -la", "ls <redacted>",
      "cat README.md | head", "grep -rn foo src", "git status && git diff", "sed -n", "find . -name x", "pwd",
      "gh pr view", "git rev-parse HEAD 2>&1", "echo hi", "cd src && ls",
    ]) expect(isReadOnlyBash(c), c).toBe(true);
  });
  it("treats writes, builds and unknown commands as not read-only", () => {
    for (const c of [
      "npm test", "swift build", "git add .", "git commit", "git push", "git branch -d x", "rm -rf x", "mkdir x", "touch a",
      "echo hi > f", "cat a >> b", "sed -i s/a/b/ f", "find . -delete", "git status && npm test", "cat x | tee y", "ls $(rm x)",
      "xcodebuild test", undefined as unknown as string,
    ]) expect(isReadOnlyBash(c), String(c)).toBe(false);
  });
});

describe("activitySince", () => {
  it("only counts activity after the last prompt_submit", () => {
    const events = [tool("Edit", { file_path: "a.ts" }), ev("prompt_submit"), tool("Read", { file_path: "a.ts" }), bash("git status")];
    expect(activitySince(events)).toMatchObject({ edited: false, ranCommand: false });
    expect(activitySince([...events, tool("Write", { file_path: "b.ts" })])).toMatchObject({ edited: true, editedPaths: ["b.ts"] });
    expect(activitySince([...events, bash("npm test")])).toMatchObject({ edited: false, ranCommand: true });
    expect(activitySince([ev("file_edit", { tool: { name: "x", input: { file_path: "c.ts" } } })]).edited).toBe(true);
    expect(activitySince([])).toEqual({ edited: false, ranCommand: false, editedPaths: [] });
  });
});

describe("done-check relevance and gating", () => {
  const ui = rule("ui", { text: "Verify from a clean state (fresh account, new sim, reload)" });
  const gen = rule("gen", { text: "Show evidence the feature used the user's real data" });
  const setup = (goal: string, rules = [ui, gen]) => {
    const store = openStore(":memory:");
    captureGoal(store, ev("prompt_submit"), goal);
    store.insertEvent(ev("prompt_submit"));
    for (const r of rules) store.upsertRule(r);
    return store;
  };

  it("a pure Q&A turn (no edits, only reads) does not block", () => {
    const store = setup("Explain how the uploader works");
    store.insertEvent(tool("Read", { file_path: "a.ts" }));
    store.insertEvent(bash("git log"));
    expect(doneCheck(store, ev("stop"), false)).toEqual({ action: "allow" });
  });

  it("an earlier turn's edits do not count for a later Q&A turn", () => {
    const store = setup("Fix the uploader");
    store.insertEvent(tool("Edit", { file_path: "a.ts" }));
    store.insertEvent(ev("prompt_submit"));
    expect(doneCheck(store, ev("stop"), false)).toEqual({ action: "allow" });
  });

  it("a file edit or write makes the turn eligible", () => {
    for (const e of [tool("Write", { file_path: "a.ts" }), tool("Edit", { file_path: "a.ts" })]) {
      const store = setup("Fix the uploader retry logic");
      store.insertEvent(e);
      expect(doneCheck(store, ev("stop"), false).action).toBe("deny");
    }
  });

  it("a turn with commands but no code changes does not block", () => {
    const store = setup("Fix the uploader retry logic");
    store.insertEvent(bash("launchctl kickstart -k gui/501/dev.example.daemon"));
    store.insertEvent(bash("npm test"));
    expect(doneCheck(store, ev("stop"), false)).toEqual({ action: "allow" });
  });

  it("the checklist names the latest request, not the first prompt of the session", () => {
    const store = openStore(":memory:");
    captureGoal(store, ev("prompt_submit"), "Build the onboarding flow");
    captureGoal(store, ev("prompt_submit"), "Now fix the retry logic in the uploader");
    store.insertEvent(ev("prompt_submit"));
    store.upsertRule(gen);
    store.insertEvent(tool("Edit", { file_path: "src/uploader.ts" }));
    const a = doneCheck(store, ev("stop"), false);
    expect(a.action).toBe("deny");
    if (a.action !== "deny") return;
    expect(a.reason).toContain("Goal: Now fix the retry logic in the uploader");
    expect(a.reason).not.toContain("onboarding");
  });

  it("latestGoal falls back to the first goal and ignores trivial acknowledgements", () => {
    expect(latestGoal("Build the flow")).toBe("Build the flow");
    expect(latestGoal("Build the flow\n+ Fix the retry logic\n+ Add tests for retries")).toBe("Add tests for retries");
    const store = openStore(":memory:");
    captureGoal(store, ev("prompt_submit"), "Build the onboarding flow");
    captureGoal(store, ev("prompt_submit"), "yes");
    expect(latestGoal(store.getTask("task_" + ev("stop").sessionId)!.goal)).toBe("Build the onboarding flow");
  });

  it("sim/UI rules are left out of a non-UI turn, general rules stay", () => {
    const store = setup("Fix the uploader retry logic");
    store.insertEvent(tool("Edit", { file_path: "src/uploader.ts" }));
    const a = doneCheck(store, ev("stop"), false);
    expect(a.action).toBe("deny");
    if (a.action !== "deny") return;
    expect(a.reason).toContain("real data");
    expect(a.reason).not.toContain("new sim");
  });

  it("sim/UI rules are included when the goal or edited files are UI work", () => {
    const byGoal = setup("Build the onboarding screen");
    byGoal.insertEvent(tool("Edit", { file_path: "src/x.ts" }));
    const a = doneCheck(byGoal, ev("stop"), false);
    expect(a.action === "deny" && a.reason.includes("new sim")).toBe(true);
    const byPath = setup("Tidy things up");
    byPath.insertEvent(tool("Edit", { file_path: "src/components/Button.tsx" }));
    const b = doneCheck(byPath, ev("stop"), false);
    expect(b.action === "deny" && b.reason.includes("new sim")).toBe(true);
  });

  it("does not block when no rule is relevant (only UI rules, non-UI work)", () => {
    const store = setup("Fix the uploader retry logic", [ui]);
    store.insertEvent(tool("Edit", { file_path: "src/uploader.ts" }));
    expect(doneCheck(store, ev("stop"), false)).toEqual({ action: "allow" });
  });

  it("involvesUi / relevantRules", () => {
    expect(involvesUi("Fix the parser", ["src/parse.ts"])).toBe(false);
    expect(involvesUi("Fix the parser", ["src/views/Home.tsx"])).toBe(true);
    expect(involvesUi("Polish the app layout", [])).toBe(true);
    expect(relevantRules([ui, gen], "Fix the parser", []).map((r) => r.id)).toEqual(["gen"]);
    expect(relevantRules([ui, gen], "Polish the app layout", []).map((r) => r.id)).toEqual(["ui", "gen"]);
  });

  it("end to end through handle(): Q&A turn is not blocked, an editing turn is", async () => {
    const store = openStore(":memory:");
    configureEngine({ store });
    store.upsertRule(gen);
    await handle(ev("prompt_submit"), { prompt: "How does the retry logic work in the uploader?" });
    await handle(tool("Read", { file_path: "a.ts" }), { tool_name: "Read", tool_input: { file_path: "a.ts" } });
    expect(await handle(ev("stop"), { stop_hook_active: false })).toEqual({ action: "allow" });

    await handle(ev("prompt_submit"), { prompt: "Now fix the retry logic in the uploader" });
    await handle(tool("Edit", { file_path: "a.ts" }), { tool_name: "Edit", tool_input: { file_path: "a.ts" } });
    expect((await handle(ev("stop"), { stop_hook_active: false })).action).toBe("deny");
    configureEngine(undefined);
  });
});
