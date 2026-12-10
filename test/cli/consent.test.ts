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

  it("declining (q) includes nothing", async () => {
    const io = scriptedPrompter(["q"]);
    expect(await consentStep(io, repos, env)).toEqual({ consented: false, includedRepos: [] });
    expect(io.out.join("\n")).toContain("Nothing was read");
  });

  it("closed input is no consent", async () => {
    expect((await consentStep(scriptedPrompter([]), repos, env)).consented).toBe(false);
  });

  it("Enter takes every repo, and the question says so", async () => {
    const io = scriptedPrompter([""]);
    expect((await consentStep(io, repos, env)).includedRepos).toHaveLength(3);
    const out = io.out.join("\n");
    expect(out).toContain("Step 1 of 3 · Learn from your past sessions");
    expect(out).toContain("Found 6 sessions in 3 repos.");
    expect(out).toContain("Learn from all 3? [Enter = yes · c = choose · n = start fresh · ? = what it reads]");
  });

  it("an answer it doesn't know is asked again, never taken", async () => {
    const io = scriptedPrompter(["personify status", "3", "n"]);
    expect((await consentStep(io, repos, env)).includedRepos).toEqual([]);
    expect(io.out.join("\n").match(/Didn't understand/g)).toHaveLength(2);
  });

  it("? shows everything it reads, then asks again", async () => {
    const io = scriptedPrompter(["?", "n"]);
    await consentStep(io, repos, env);
    expect(io.out.join("\n")).toMatch(/NEVER READS/);
  });

  it("n learns from no repos, but setup goes on", async () => {
    expect(await consentStep(scriptedPrompter(["n"]), repos, env)).toEqual({ consented: true, includedRepos: [] });
  });

  it("--yes takes all listed repos and still prints the consent text", async () => {
    const io = scriptedPrompter([]);
    expect((await consentStep(io, repos, env, true)).includedRepos).toHaveLength(3);
    expect(io.out.join("\n")).toMatch(/NEVER READS/);
  });

  it("includes only the checked repos, as absolute roots", async () => {
    const io = scriptedPrompter(["c", "1 3"]);
    expect(await consentStep(io, repos, env)).toEqual({
      consented: true,
      includedRepos: ["/home/u/code/a", "/home/u/code/c"],
    });
  });

  it("re-asks on bad input", async () => {
    const io = scriptedPrompter(["c", "99", "2"]);
    expect((await consentStep(io, repos, env)).includedRepos).toEqual(["/home/u/code/b"]);
    expect(io.out.join("\n")).toMatch(/Didn't understand/);
  });
});
