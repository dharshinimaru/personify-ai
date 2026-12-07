import { describe, expect, it } from "vitest";
import { scriptedPrompter } from "../../src/cli/io.js";
import { CREDENTIAL_LINE, redLinesStep, withCredentialLine } from "../../src/cli/redlines.js";

describe("red lines step", () => {
  it("shows credential access pre-checked and locked", async () => {
    const io = scriptedPrompter([""]);
    await redLinesStep(io);
    expect(io.out.join("\n")).toMatch(/\[x\]\s+1\. Credential access/);
  });

  const DEFAULTS = [
    CREDENTIAL_LINE,
    { kind: "action", action: "delete_files" },
    { kind: "action", action: "force_push" },
    { kind: "action", action: "db_migration" },
  ];

  it("Enter keeps the pre-checked defaults", async () => {
    const io = scriptedPrompter(["", ""]);
    expect(await redLinesStep(io)).toEqual(DEFAULTS);
    expect(io.out.join("\n")).toContain("Step 4 of 5 · Your red lines");
  });

  it("numbers check and uncheck", async () => {
    expect(await redLinesStep(scriptedPrompter(["3 4", "", "n"]))).toEqual(DEFAULTS.slice(0, 2));
  });

  it("selecting 1 (credentials) cannot remove or duplicate it", async () => {
    expect(await redLinesStep(scriptedPrompter(["1", "", "n"]))).toEqual(DEFAULTS);
  });

  it("protected paths are a separate yes/no; an empty line finishes only the paths", async () => {
    const io = scriptedPrompter(["", "y", "infra/**", "infra/**", "bad\u0001glob", "**/migrations/**", "", "left for the next step"]);
    expect(await redLinesStep(io)).toEqual([...DEFAULTS, { kind: "path", glob: "infra/**" }, { kind: "path", glob: "**/migrations/**" }]);
    expect(await io.ask("next")).toBe("left for the next step");
  });

  it("re-asks on bad input", async () => {
    const io = scriptedPrompter(["zzz", "", "n"]);
    expect(await redLinesStep(io)).toEqual(DEFAULTS);
    expect(io.out.join("\n")).toMatch(/Didn't understand/);
  });

  it("a re-run keeps what is set, and --yes asks nothing", async () => {
    const current = [CREDENTIAL_LINE, { kind: "path", glob: "x/**" }] as const;
    expect(await redLinesStep(scriptedPrompter([]), { current: [...current], yes: true })).toEqual(current);
  });

  it("withCredentialLine puts it first and never duplicates", () => {
    const f = { kind: "action", action: "force_push" } as const;
    expect(withCredentialLine([f, CREDENTIAL_LINE, CREDENTIAL_LINE])).toEqual([CREDENTIAL_LINE, f]);
  });
});
