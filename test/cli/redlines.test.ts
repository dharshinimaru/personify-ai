import { describe, expect, it } from "vitest";
import { scriptedPrompter } from "../../src/cli/io.js";
import { CREDENTIAL_LINE, editRedLines, redLinesStep, withCredentialLine } from "../../src/cli/redlines.js";

describe("red lines step", () => {
  const DEFAULTS = [
    CREDENTIAL_LINE,
    { kind: "action", action: "delete_files" },
    { kind: "action", action: "force_push" },
    { kind: "action", action: "db_migration" },
  ] as const;
  const step = async (answers: string[]) => {
    const io = scriptedPrompter(answers);
    const lines = await redLinesStep(io);
    return { lines, out: io.out.join("\n") };
  };

  it("Enter keeps the recommended ones, with no numbers to toggle", async () => {
    const r = await step([""]);
    expect(r.lines).toEqual(DEFAULTS);
    expect(r.out).toContain("Step 2 of 3 · What it will never decide for you");
    expect(r.out).toContain("Credentials (always) · Deleting files · Force push · Database migrations");
    expect(r.out).not.toMatch(/\[x\]|\b2\./);
  });

  it("removes and adds in words, and prints the result before saving", async () => {
    const r = await step(["remove migrations, add path infra/**", ""]);
    expect(r.lines).toEqual([...DEFAULTS.slice(0, 3), { kind: "path", glob: "infra/**" }]);
    expect(r.out).toContain("Now: Credentials (always) · Deleting files · Force push · path infra/**");
    expect(r.out).toContain("Saved: Credentials, Deleting files, Force push, path infra/**");
  });

  it("saying something twice never switches it off", async () => {
    expect((await step(["add force push", "add force push", ""])).lines).toEqual(DEFAULTS);
    const off = await step(["remove force push", "remove force push", ""]);
    expect(off.lines.filter((l) => l.kind === "action" && l.action === "force_push")).toEqual([]);
  });

  it("credentials cannot be removed", async () => {
    const r = await step(["remove credentials", ""]);
    expect(r.lines).toEqual(DEFAULTS);
    expect(r.out).toContain("Credentials are always yours");
  });

  it("re-asks on anything it doesn't understand, and changes nothing", async () => {
    const r = await step(["3", "remove force push and make coffee", "git status", ""]);
    expect(r.lines).toEqual(DEFAULTS);
    expect(r.out.match(/Didn't understand/g)).toHaveLength(3);
  });

  it("adds and removes a path, and refuses a bad one", () => {
    const added = editRedLines([], "add path db/schema.sql");
    expect(added).toEqual({ lines: [CREDENTIAL_LINE, { kind: "path", glob: "db/schema.sql" }] });
    expect("lines" in added && editRedLines(added.lines, "remove db/schema.sql")).toEqual({ lines: [CREDENTIAL_LINE] });
    expect(editRedLines([], "add path bad\u0001")).toHaveProperty("error");
    expect(editRedLines([], "remove path nope")).toHaveProperty("error");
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
