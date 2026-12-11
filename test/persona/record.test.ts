/** What a decision record holds: the situation, the options, which one was taken, and how firmly. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildSettings } from "../../src/cli/init.js";
import { openStore, type Store } from "../../src/daemon/store.js";
import { notePermission } from "../../src/persona/capture.js";
import { choicesFor, firmWord, personOption, repoFacts, stageInPrompt, taskTypeOf } from "../../src/persona/situation.js";
import type { AgentEvent, EventKind } from "../../src/shared/schema.js";
import { consult } from "../../src/v3/consult.js";
import { tempHome } from "../cli/helpers.js";

let t: ReturnType<typeof tempHome>;
let store: Store;
afterEach(() => {
  store?.close();
  t?.cleanup();
});

const T0 = Date.parse("2026-06-10T09:00:00.000Z");
const at = (s: number): string => new Date(T0 + s * 1000).toISOString();

export function setUpRepo(home: string): string {
  const root = join(home, "code", "app");
  mkdirSync(join(root, "test"), { recursive: true });
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, "tsconfig.json"), "{}");
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "0.0.1", dependencies: { next: "1", react: "1" }, devDependencies: { typescript: "5" }, scripts: { test: "vitest" } }));
  return root;
}

let n = 0;
async function hook(root: string, kind: EventKind, secs: number, over: { tool?: { name: string; input: Record<string, unknown> }; raw?: Record<string, unknown> } = {}): Promise<string> {
  const id = `ev${++n}`;
  const event: AgentEvent = { id, agent: "claude_code", kind, sessionId: "s1", timestamp: at(secs), cwd: root, repo: "app", ...(over.tool ? { tool: over.tool } : {}) };
  const raw = { ...(over.tool ? { tool_input: over.tool.input } : {}), ...over.raw };
  await consult({ store }, { event, raw, info: { repo: "app", root }, existing: { action: "allow" } });
  return `v3:${id}`;
}

describe("rules for the prompt and the repo", () => {
  it("task type, stage and firm words", () => {
    expect(taskTypeOf("fix the failing login test")).toBe("fix");
    expect(taskTypeOf("add a settings page")).toBe("feature");
    expect(taskTypeOf("refactor the store")).toBe("refactor");
    expect(taskTypeOf("update the README")).toBe("docs");
    expect(taskTypeOf("add tests for the parser")).toBe("test");
    expect(taskTypeOf("how does the daemon start?")).toBe("research");
    expect(taskTypeOf("ok")).toBe("other");
    expect(stageInPrompt("quick prototype of the chart")).toBe("prototype");
    expect(stageInPrompt("this goes to production")).toBe("production");
    expect(firmWord("never force push")).toBe("never");
    expect(firmWord("skip tests for now")).toBe("for_now");
    expect(firmWord("sure")).toBeUndefined();
  });

  it("language, framework and whether tests exist", () => {
    t = tempHome();
    const root = setUpRepo(t.home);
    expect(repoFacts(root)).toEqual({ language: "typescript", framework: "next", testsExist: true, stage: "unknown" });
    expect(repoFacts(join(t.home, "nowhere")).language).toBe("unknown");
  });

  it("which option the person ended with", () => {
    const scope = choicesFor("scope", { wide: true });
    expect(scope.agent).toBe("bigger");
    expect(personOption({ choice: "proceed", choices: scope })).toBe("bigger");
    expect(personOption({ choice: "check", choices: scope }, "only change the one file")).toBe("smaller");
    expect(personOption({ choice: "check", alt: "Ask me first", choices: choicesFor("risk") })).toBe("ask");
    expect(personOption({ choice: "check", choices: choicesFor("done") }, "did you even run it?")).toBe("verify_first");
    expect(personOption({ choices: choicesFor("risk") })).toBeUndefined();
  });
});

describe("the record of a live call", () => {
  it("has the situation, the options and the one taken, then what you did and how fast", async () => {
    t = tempHome();
    const root = setUpRepo(t.home);
    store = openStore(t.env.dbPath);
    store.saveSettings(buildSettings(undefined, [], [root]));
    await hook(root, "prompt_submit", 0, { raw: { prompt: "fix the crash today" } });
    await hook(root, "pre_tool", 30, { tool: { name: "Bash", input: { command: "npm test" } } });
    const edit = await hook(root, "pre_tool", 130, { tool: { name: "Edit", input: { file_path: join(root, "src/a.ts"), new_string: "one\ntwo\nthree" } } });

    const r = store.getV3(edit)!;
    expect(r.situation).toEqual({ taskType: "fix", language: "typescript", framework: "next", step: 2, minutes: 2, filesChanged: 1, testsRun: true, pendingFiles: 1, pendingLines: 3, away: false, testsExist: true, stage: "unknown", deadline: true });
    expect(r.choices).toEqual({ family: "approach", offered: ["extend", "new", "refactor_first"], agent: "extend" });
    expect(r.files).toEqual(["src/a.ts"]);

    await hook(root, "stop", 200);
    await hook(root, "prompt_submit", 210, { raw: { prompt: "no, never edit that, revert it" } });
    const done = store.getV3(edit)!;
    expect(done.choice).toBe("check");
    expect(done.strength).toMatchObject({ answerSeconds: 10, pace: "immediate", words: "never" });
  });

  it("an agent's own options are the options", async () => {
    t = tempHome();
    const root = setUpRepo(t.home);
    store = openStore(t.env.dbPath);
    const input = { questions: [{ question: "Which cache?", options: [{ label: "Redis" }, { label: "In memory (Recommended)" }] }] };
    const id = await hook(root, "pre_tool", 5, { tool: { name: "AskUserQuestion", input } });
    expect(store.getV3(id)!.choices).toMatchObject({ family: "approach", offered: ["In memory", "Redis"], agent: "In memory" });
    await hook(root, "post_tool", 20, { tool: { name: "AskUserQuestion", input }, raw: { tool_response: { answers: { "Which cache?": "Redis" } } } });
    expect(store.getV3(id)!.choices!.person).toBe("Redis");
  });

  it("a rejected permission prompt is a deny, timed", async () => {
    t = tempHome();
    const root = setUpRepo(t.home);
    store = openStore(t.env.dbPath);
    const id = await hook(root, "pre_tool", 5, { tool: { name: "Bash", input: { command: "git push origin main" } } });
    notePermission(store, { ts: at(95), tool: "Bash", what: "Bash: git push", outcome: "rejected", repo: "app" });
    expect(store.getV3(id)).toMatchObject({ choice: "check", choices: { agent: "proceed", person: "deny" }, strength: { answerSeconds: 90, pace: "hesitated" } });
  });
});
