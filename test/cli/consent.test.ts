import { describe, expect, it } from "vitest";
import { consentStep, consentText, parseSelection } from "../../src/cli/consent.js";
import { makeEnv } from "../../src/cli/env.js";
import { scriptedPrompter } from "../../src/cli/io.js";

const env = makeEnv("/home/u", 0);
const repos = [
  { root: "/home/u/code/a", name: "a", transcripts: 3 },
  { root: "/home/u/code/b", name: "b", transcripts: 1 },
  { root: "/home/u/code/c", name: "c", transcripts: 2 },
];

describe("parseSelection", () => {
  it("parses lists, ranges, all, none", () => {
    expect(parseSelection("1 3", 3)).toEqual([0, 2]);
    expect(parseSelection("1,2-3", 3)).toEqual([0, 1, 2]);
    expect(parseSelection("all", 3)).toEqual([0, 1, 2]);
    expect(parseSelection("", 3)).toEqual([]);
    expect(parseSelection("4", 3)).toBeUndefined();
    expect(parseSelection("0", 3)).toBeUndefined();
    expect(parseSelection("x", 3)).toBeUndefined();
    expect(parseSelection("3-1", 3)).toBeUndefined();
  });
});

describe("consent screen", () => {
  it("states what is read, never read, and local-only", () => {
    const t = consentText(env).join("\n");
    expect(t).toMatch(/READS/);
    expect(t).toMatch(/NEVER READS/);
    expect(t).toMatch(/\.env/);
    expect(t).toMatch(/LOCAL-ONLY/);
    expect(t).toMatch(/127\.0\.0\.1/);
    expect(t).toMatch(/model running on this machine/);
    expect(t).not.toMatch(/Anthropic/);
    expect(t).not.toMatch(/accura/i);
  });

  it("declining consent includes nothing", async () => {
    const io = scriptedPrompter(["n"]);
    expect(await consentStep(io, repos, env)).toEqual({ consented: false, includedRepos: [] });
  });

  it("default (Enter) is no consent", async () => {
    expect((await consentStep(scriptedPrompter([""]), repos, env)).consented).toBe(false);
    expect((await consentStep(scriptedPrompter([]), repos, env)).consented).toBe(false);
  });

  it("includes only the checked repos, as absolute roots", async () => {
    const io = scriptedPrompter(["y", "1 3"]);
    expect(await consentStep(io, repos, env)).toEqual({
      consented: true,
      includedRepos: ["/home/u/code/a", "/home/u/code/c"],
    });
  });

  it("re-asks on bad input; Enter means none", async () => {
    const io = scriptedPrompter(["y", "99", ""]);
    const r = await consentStep(io, repos, env);
    expect(r.includedRepos).toEqual([]);
    expect(io.out.join("\n")).toMatch(/Didn't understand/);
  });
});
