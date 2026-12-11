import { mkdirSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { forgetCommand } from "../../src/cli/forgetCmd.js";
import { scriptedPrompter } from "../../src/cli/io.js";
import { openStore } from "../../src/daemon/store.js";
import { rule } from "../helpers/engineFixtures.js";
import { tempHome } from "./helpers.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

function setup(): void {
  t = tempHome();
  mkdirSync(t.env.personifyDir, { recursive: true });
  const store = openStore(t.env.dbPath);
  store.upsertRule(rule("aaaa1111", { text: "Ask before running bash commands", timesSeen: 9 }));
  store.upsertRule(rule("bbbb2222", { text: "Ask before deleting files", timesSeen: 5 }));
  store.upsertRule(rule("cccc3333", { text: "Prefer the stdlib over new dependencies", timesSeen: 2 }));
  store.close();
}

const left = (): string[] => {
  const store = openStore(t.env.dbPath);
  const ids = store.listRules().map((r) => r.id).sort();
  store.close();
  return ids;
};

const forget = async (words: string, answers: string[] = []) => {
  const io = scriptedPrompter(answers);
  const r = await forgetCommand(t.env, io, words ? words.split(" ") : []);
  return { ok: r.ok, text: [...io.out, ...r.lines].join("\n") };
};

describe("forget", () => {
  it("takes a number from the list, words, or the code", async () => {
    setup();
    expect((await forget("2")).text).toContain("Deleted rule: Ask before deleting files");
    expect((await forget("the bash one")).text).toContain("Deleted rule: Ask before running bash commands");
    expect((await forget("cccc3333")).ok).toBe(true);
    expect(left()).toEqual([]);
  });

  it("with nothing said, shows the numbered list and asks", async () => {
    setup();
    const r = await forget("", ["dependencies"]);
    expect(r.text).toContain("   1. Ask before running bash commands");
    expect(r.text).toContain("   3. Prefer the stdlib over new dependencies");
    expect(left()).toEqual(["aaaa1111", "bbbb2222"]);
  });

  it("Enter cancels", async () => {
    setup();
    expect((await forget("", [""])).text).toContain("Nothing was forgotten.");
    expect(left()).toHaveLength(3);
  });

  it("several matches: shows them with their numbers and deletes nothing", async () => {
    setup();
    const r = await forget("ask");
    expect(r.ok).toBe(false);
    expect(r.text).toContain("could be any of these");
    expect(r.text).toContain("2. Ask before deleting files");
    expect(left()).toHaveLength(3);
  });

  it("a typed placeholder gets one plain line", async () => {
    setup();
    for (const typed of ["<id>", "<rule-id>", "id"]) {
      const r = await forget(typed);
      expect(r.text).toBe("  Put a number or a few words there, e.g. personify forget 3");
    }
    expect((await forget("9")).text).toContain('No rule matches "9"');
    expect(left()).toHaveLength(3);
  });
});
