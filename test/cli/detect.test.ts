import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { decodeProjectDir, detect, findGitRoot, renderDetection } from "../../src/cli/detect.js";
import { makeRepo, projectDirFor, tempHome, writeTranscript } from "./helpers.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

describe("detect (counts only)", () => {
  it("finds agents, counts transcripts per git repo, skips non-repos", async () => {
    t = tempHome();
    const { env, home } = t;
    mkdirSync(env.claudeDir, { recursive: true });
    mkdirSync(env.cursorDir, { recursive: true });
    const a = makeRepo(home, "my-alpha"); // dash in the name must still decode
    const b = makeRepo(home, "beta");
    const plain = join(home, "scratch");
    mkdirSync(join(a, "src"), { recursive: true });
    mkdirSync(plain, { recursive: true });
    writeTranscript(env, "s1", a);
    writeTranscript(env, "s2", join(a, "src")); // subdir resolves to repo root
    writeTranscript(env, "s3", b);
    writeTranscript(env, "s4", plain);
    const d = await detect(env);
    expect(d.agents).toEqual({ claudeCode: true, cursor: true, codex: false });
    expect(d.claudeTranscripts).toBe(4);
    expect(d.repos.map((r) => [r.name, r.transcripts])).toEqual([["my-alpha", 2], ["beta", 1]]);
    expect(d.otherTranscripts).toBe(1);
    expect(renderDetection(d).join("\n")).toContain("Agents found: Claude Code (4 past sessions), Cursor");
  });

  it("never opens a transcript file (works even when they are unreadable)", async () => {
    t = tempHome();
    const a = makeRepo(t.home, "alpha");
    const files = [writeTranscript(t.env, "s1", a), writeTranscript(t.env, "s2", a)];
    for (const f of files) chmodSync(f, 0o000);
    const d = await detect(t.env);
    expect(d.claudeTranscripts).toBe(2);
    expect(d.repos).toEqual([{ root: a, name: "alpha", transcripts: 2 }]);
    for (const f of files) chmodSync(f, 0o600);
  });

  it("handles a machine with nothing installed", async () => {
    t = tempHome();
    const d = await detect(t.env);
    expect(d.agents).toEqual({ claudeCode: false, cursor: false, codex: false });
    expect(d.repos).toEqual([]);
  });

  it("decodes only paths that exist", () => {
    t = tempHome();
    const a = makeRepo(t.home, "x-y");
    expect(decodeProjectDir(projectDirFor(a))).toBe(a);
    expect(decodeProjectDir(projectDirFor(join(t.home, "gone")))).toBeUndefined();
    expect(decodeProjectDir("not-encoded")).toBeUndefined();
  });

  it("findGitRoot returns undefined outside a repo", () => {
    t = tempHome();
    expect(findGitRoot(t.home)).toBeUndefined();
  });
});
