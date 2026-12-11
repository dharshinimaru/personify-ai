import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonControl } from "../../src/cli/daemonControl.js";
import { forgetRepo, forgetRule } from "../../src/cli/forget.js";
import { runInit } from "../../src/cli/init.js";
import { scriptedPrompter } from "../../src/cli/io.js";
import { forgottenRulesLines, restoreRule } from "../../src/cli/rulesCmd.js";
import { openStore, type Store } from "../../src/daemon/store.js";
import { forgottenRules, isForgotten, rememberForgotten, ruleWords } from "../../src/engine/forgotten.js";
import type { LlmClient } from "../../src/engine/llm.js";
import { rule } from "../helpers/engineFixtures.js";
import { makeRepo, projectDirFor, tempHome } from "./helpers.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

const daemon: DaemonControl = { isUp: async () => false, start: async () => ({ started: true }), stop: async () => ({ stopped: true }) };
/** The model words the same rule a little differently the second time. */
const llm = (text: string): LlmClient => ({
  async complete({ user }) {
    const idx = [...user.matchAll(/"i":(\d+)/g)].map((m) => Number(m[1]));
    return JSON.stringify([{ text, scope: "global", strength: "strong", sourceIndexes: idx }]);
  },
});

function seed(): void {
  const repo = makeRepo(t.home, "myapp");
  const fixture = new URL("../fixtures/transcripts/correction.jsonl", import.meta.url);
  for (const s of ["a1", "a2"]) {
    const dir = join(t.env.claudeProjectsDir, projectDirFor(repo));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${s}.jsonl`), readFileSync(fixture, "utf8").replaceAll("/home/test/proj-alpha", repo).replaceAll("sess-alpha-0001", s));
  }
}

const init = (text: string) => runInit({ io: scriptedPrompter([]), env: t.env, daemon, llm: () => llm(text), pathVar: "", yes: true });
const withStore = <T>(f: (s: Store) => T): T => {
  const store = openStore(t.env.dbPath);
  try {
    return f(store);
  } finally {
    store.close();
  }
};
const texts = (): string[] => withStore((s) => s.listRules().map((r) => r.text));

describe("deleted rules stay deleted", () => {
  const WORDING = "Prefer the stdlib over new dependencies";

  it("forget, then init on the same history: still gone, even reworded; restore brings it back", async () => {
    t = tempHome();
    seed();
    await init(WORDING);
    const learned = withStore((s) => s.listRules().find((r) => r.text === WORDING))!;
    expect(learned).toBeDefined();

    expect(forgetRule(t.env, learned.id.slice(0, 8)).lines.join("\n")).toContain("It stays deleted.");
    await init(WORDING);
    expect(texts()).not.toContain(WORDING);
    await init("Always prefer the stdlib over new dependencies.");
    expect(texts().filter((x) => /stdlib/.test(x))).toEqual([]);

    expect(forgottenRulesLines(t.env).join("\n")).toContain(WORDING);
    expect(restoreRule(t.env, "1")).toMatchObject({ ok: true });
    expect(texts()).toContain(WORDING);
    expect(forgottenRulesLines(t.env)).toEqual(["  Nothing deleted."]);
  });

  it("a different rule is still learned", async () => {
    t = tempHome();
    seed();
    await init(WORDING);
    forgetRule(t.env, withStore((s) => s.listRules().find((r) => r.text === WORDING))!.id);
    await init("Write the test before the fix");
    expect(texts()).toContain("Write the test before the fix");
  });

  it("matches on meaning and scope", () => {
    t = tempHome();
    mkdirSync(t.env.personifyDir, { recursive: true });
    withStore((s) => {
      rememberForgotten(s, rule("a", { text: "Ask before deleting files", scope: { kind: "repo", repo: "app" } }));
      const there = { kind: "repo" as const, repo: "app" };
      expect(isForgotten(s, { id: "z", text: "Always ask before you delete any file.", scope: there })).toBe(true);
      expect(isForgotten(s, { id: "z", text: "Ask before deleting files", scope: { kind: "repo", repo: "other" } })).toBe(false);
      expect(isForgotten(s, { id: "z", text: "Never ask before deleting files", scope: there })).toBe(false);
      expect(isForgotten(s, { id: "z", text: "Ask before pushing", scope: there })).toBe(false);
      // A rule dropped on the way in never reaches the list; saying it yourself puts it back.
      s.upsertRule(rule("a", { text: "Ask before deleting files", scope: there }));
      expect(s.listRules()).toEqual([]);
      s.upsertRule(rule("a", { text: "Ask before deleting files", scope: there, confirmedByUser: true }));
      expect(s.listRules()).toHaveLength(1);
      expect(forgottenRules(s)).toEqual([]);
    });
    expect(ruleWords("Don't push on Fridays")).toEqual(ruleWords("Never push on Fridays"));
  });

  it("forgetting a repo keeps the note but not the wording", async () => {
    t = tempHome();
    mkdirSync(t.env.personifyDir, { recursive: true });
    const scoped = rule("a", { text: "Keep generated files out of src", scope: { kind: "repo", repo: "app" } });
    withStore((s) => {
      rememberForgotten(s, scoped);
      s.upsertRule(rule("b", { text: "Another one", scope: { kind: "repo", repo: "app" } }));
    });
    await forgetRepo(t.env, scriptedPrompter([]), "app", { yes: true });
    withStore((s) => {
      expect(forgottenRules(s)[0]!.rule).toBeUndefined();
      expect(isForgotten(s, scoped)).toBe(true);
    });
  });
});
