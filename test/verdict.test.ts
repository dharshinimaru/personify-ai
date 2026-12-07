import { describe, it, expect } from "vitest";
import type { Decision } from "../src/shared/schema.js";
import { actualOutcome, predictedVerdict } from "../src/engine/verdict.js";

type Input = Pick<Decision, "signal" | "options" | "chosen">;

const d = (p: Partial<Input> = {}): Input => ({ signal: "correction", options: [], chosen: "keep it simple", ...p });

describe("actualOutcome: accept signal", () => {
  it("is an accept verdict with no instead", () => {
    expect(actualOutcome(d({ signal: "accept", chosen: "accept" }))).toStrictEqual({ kind: "verdict", verdict: "accept" });
  });

  it("ignores any chosen text, so no instead is carried", () => {
    expect(actualOutcome(d({ signal: "accept", chosen: "use redis" }))).toStrictEqual({ kind: "verdict", verdict: "accept" });
  });

  it("wins over the multiple-choice rule (accept with 2+ options is still an accept verdict)", () => {
    expect(actualOutcome(d({ signal: "accept", options: ["a", "b"], chosen: "a" }))).toStrictEqual({
      kind: "verdict",
      verdict: "accept",
    });
  });
});

describe("actualOutcome: answer with 2+ options is a choice", () => {
  it("returns the chosen option label", () => {
    expect(actualOutcome(d({ signal: "answer", options: ["redis", "in-memory cache"], chosen: "in-memory cache" }))).toStrictEqual({
      kind: "choice",
      chosen: "in-memory cache",
    });
  });

  it("works for three or more options", () => {
    expect(actualOutcome(d({ signal: "answer", options: ["a", "b", "c"], chosen: "c" }))).toStrictEqual({
      kind: "choice",
      chosen: "c",
    });
  });

  it("with no chosen text, the chosen label is the empty string", () => {
    expect(actualOutcome(d({ signal: "answer", options: ["a", "b"], chosen: undefined }))).toStrictEqual({
      kind: "choice",
      chosen: "",
    });
  });
});

describe("actualOutcome: answer with fewer than 2 options is a reject with instead", () => {
  it("zero options: the chosen text is the instead", () => {
    expect(actualOutcome(d({ signal: "answer", options: [], chosen: "use vitest" }))).toStrictEqual({
      kind: "verdict",
      verdict: "reject",
      instead: "use vitest",
    });
  });

  it("one option: still a reject, not a choice", () => {
    expect(actualOutcome(d({ signal: "answer", options: ["src/a.ts"], chosen: "move it" }))).toStrictEqual({
      kind: "verdict",
      verdict: "reject",
      instead: "move it",
    });
  });

  it("trims the instead text", () => {
    expect(actualOutcome(d({ signal: "answer", options: [], chosen: "  use vitest  " }))).toStrictEqual({
      kind: "verdict",
      verdict: "reject",
      instead: "use vitest",
    });
  });
});

describe("actualOutcome: other signals are rejects", () => {
  it.each(["correction", "edit", "revert"] as const)("%s is a reject with instead, even with 2+ options", (signal) => {
    expect(actualOutcome(d({ signal, options: ["a", "b"], chosen: "a" }))).toStrictEqual({
      kind: "verdict",
      verdict: "reject",
      instead: "a",
    });
  });

  it("a missing signal is treated as a reject (not an accept)", () => {
    expect(actualOutcome(d({ signal: undefined, options: [], chosen: "dont do that" }))).toStrictEqual({
      kind: "verdict",
      verdict: "reject",
      instead: "dont do that",
    });
  });
});

describe("actualOutcome: placeholders carry no instead", () => {
  it.each(["interrupted", "reject", "no", "new instruction"])("'%s' is a reject with no instead", (chosen) => {
    expect(actualOutcome(d({ signal: "correction", chosen }))).toStrictEqual({ kind: "verdict", verdict: "reject" });
  });

  it.each(["INTERRUPTED", "Reject", "  No  ", "New Instruction", "NEW INSTRUCTION"])(
    "'%s' is matched case-insensitively and after trimming",
    (chosen) => {
      expect(actualOutcome(d({ signal: "answer", options: [], chosen }))).toStrictEqual({
        kind: "verdict",
        verdict: "reject",
      });
    },
  );

  it("near-miss text is not a placeholder", () => {
    for (const chosen of ["no ORM", "rejected", "new instructions", "interrupt the build"]) {
      expect(actualOutcome(d({ signal: "correction", chosen }))).toStrictEqual({
        kind: "verdict",
        verdict: "reject",
        instead: chosen,
      });
    }
  });

  it("empty, whitespace-only, or missing chosen text has no instead", () => {
    for (const chosen of ["", "   ", undefined]) {
      expect(actualOutcome(d({ signal: "correction", chosen }))).toStrictEqual({ kind: "verdict", verdict: "reject" });
    }
  });
});

describe("predictedVerdict", () => {
  it("accept when the choice equals the proposed text (case and surrounding whitespace ignored)", () => {
    expect(predictedVerdict("Use Redis ", "use redis")).toBe("accept");
    expect(predictedVerdict("npm install zod", "npm install zod")).toBe("accept");
  });

  it.each(["accept", "yes", "OK", " Proceed ", "okay", "approve"])("accept for the affirmation '%s'", (choice) => {
    expect(predictedVerdict(choice)).toBe("accept");
    expect(predictedVerdict(choice, "something else")).toBe("accept");
  });

  it("reject when the choice differs from the proposed text and is not an affirmation", () => {
    expect(predictedVerdict("postgres", "redis")).toBe("reject");
    expect(predictedVerdict("no")).toBe("reject");
    expect(predictedVerdict("reject")).toBe("reject");
    expect(predictedVerdict("use redis")).toBe("reject");
  });

  it("affirmations must be the whole choice (yes please is not an accept)", () => {
    expect(predictedVerdict("yes please")).toBe("reject");
  });
});
