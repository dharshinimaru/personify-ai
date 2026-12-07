import { describe, expect, it } from "vitest";
import { scriptedPrompter } from "../../src/cli/io.js";
import { CREDENTIAL_LINE, redLinesStep, withCredentialLine } from "../../src/cli/redlines.js";

describe("red lines step", () => {
  it("shows credential access pre-checked and locked", async () => {
    const io = scriptedPrompter([""]);
    await redLinesStep(io);
    expect(io.out.join("\n")).toMatch(/\[x\]\s+1\. Credential access/);
  });

  it("Enter saves just the locked credential line", async () => {
    expect(await redLinesStep(scriptedPrompter([""]))).toEqual([CREDENTIAL_LINE]);
  });

  it("maps checked actions to RedLine values", async () => {
    expect(await redLinesStep(scriptedPrompter(["2 3 4"]))).toEqual([
      CREDENTIAL_LINE,
      { kind: "action", action: "delete_files" },
      { kind: "action", action: "force_push" },
      { kind: "action", action: "db_migration" },
    ]);
  });

  it("selecting 1 (credentials) cannot remove or duplicate it", async () => {
    expect(await redLinesStep(scriptedPrompter(["1"]))).toEqual([CREDENTIAL_LINE]);
  });

  it("collects custom path globs, deduped, skipping junk", async () => {
    const out = await redLinesStep(scriptedPrompter(["5", "infra/**", "infra/**", "bad\u0001glob", "**/migrations/**", ""]));
    expect(out).toEqual([
      CREDENTIAL_LINE,
      { kind: "path", glob: "infra/**" },
      { kind: "path", glob: "**/migrations/**" },
    ]);
  });

  it("'all' includes custom paths and every action", async () => {
    const out = await redLinesStep(scriptedPrompter(["all", "secrets/**", ""]));
    expect(out).toHaveLength(5);
    expect(out[4]).toEqual({ kind: "path", glob: "secrets/**" });
  });

  it("re-asks on bad input", async () => {
    const io = scriptedPrompter(["zzz", "2"]);
    expect(await redLinesStep(io)).toEqual([CREDENTIAL_LINE, { kind: "action", action: "delete_files" }]);
  });

  it("withCredentialLine puts it first and never duplicates", () => {
    const f = { kind: "action", action: "force_push" } as const;
    expect(withCredentialLine([f, CREDENTIAL_LINE, CREDENTIAL_LINE])).toEqual([CREDENTIAL_LINE, f]);
  });
});
