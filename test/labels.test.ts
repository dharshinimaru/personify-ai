import { describe, expect, it } from "vitest";
import { objectsToWork } from "../src/engine/feedback.js";
import { evalKinds } from "../src/v3/evalKinds.js";
import type { V3Record } from "../src/v3/record.js";

const paste = (body: string): string => `<pasted_content id="ab12">\n${body}\n</pasted_content id="ab12">`;

describe("what counts as pushing back (invented messages)", () => {
  it.each([
    paste("Review of PR #4. Nice work. Two things approved, then three fixes before merge."),
    paste("PR #9 review. Good. One fix, then run the tests."),
    paste("I reviewed PR #2. Update the schema with the changes below."),
    paste("1. Finish the run. 2. The ending breaks the spec: the letters must come from the player."),
    paste("Looks fine. One change: raise the limit."),
    "Yes, do that. Also find out why the label doesn't match its source.",
    "No, keep the old name",
    "use the helper instead",
  ])("push-back: %s", (message) => {
    expect(objectsToWork(message)).toBe(true);
  });

  it.each([
    "open a PR for the branch into main. Title it Reports. Don't merge.",
    "The patch is in the root now. Apply it, don't rebuild the commits, then run the tests.",
    paste("Now build the second screen. Tests first. Don't commit."),
    paste("Good work, merged. Next: add the export command."),
    "run the benchmark and report the numbers",
  ])("next instruction: %s", (message) => {
    expect(objectsToWork(message)).toBe(false);
  });
});

describe("per-kind eval", () => {
  it("learns from quiz answers but never tests on them", async () => {
    const rec = (i: number, source: V3Record["source"]): V3Record => ({ id: `${source}${i}`, kind: "done", ts: new Date(Date.UTC(2026, 0, 1, i)).toISOString(), context: "said done", features: {}, options: ["proceed", "check"], choice: source === "quiz" ? "check" : "proceed", source, weight: 1 });
    const out = await evalKinds([...Array.from({ length: 14 }, (_, i) => rec(i, "history")), ...Array.from({ length: 6 }, (_, i) => rec(20 + i, "quiz"))]);
    expect(out.rows.find((r) => r.kind === "done")).toMatchObject({ test: 0 });
  });
});
