import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { credentialEscalation } from "../src/engine/gate.js";
import { mentionsCredential } from "../src/engine/redLines.js";

interface Call {
  name: string;
  tool: string;
  input: Record<string, unknown>;
}
const cases = JSON.parse(readFileSync(new URL("./fixtures/credentials/cases.json", import.meta.url), "utf8")) as { falseHolds: Call[]; negatives: Call[]; positives: { command: string; rule: string }[] };

describe("credential access is what a command opens, not what it says", () => {
  it.each(cases.falseHolds)("no hold (was held): $name", ({ tool, input }) => {
    expect(credentialEscalation({ tool, input })).toBeUndefined();
  });
  it.each(cases.negatives)("no hold: $name", ({ tool, input }) => {
    expect(credentialEscalation({ tool, input })).toBeUndefined();
  });
  it.each(cases.positives)("holds %j", ({ command, rule }) => {
    expect(credentialEscalation({ tool: "Bash", input: { command } })).toEqual({ rule });
  });
  it("checks only the files a Codex patch names", () => {
    const patch = (file: string) => ({ tool: "apply_patch", input: { command: `*** Begin Patch\n*** Update File: ${file}\n@@\n+const a = cache.key; // see ~/.ssh\n*** End Patch` } });
    expect(credentialEscalation(patch("src/a.ts"))).toBeUndefined();
    expect(credentialEscalation(patch(".env"))).toEqual({ rule: "env_file" });
  });
  it("still treats a question that names a credential as the user's to answer", () => {
    expect(mentionsCredential("Should I read the keys from .env.local?")).toBe(true);
    expect(mentionsCredential("Should I rename the helper?")).toBe(false);
  });
});
