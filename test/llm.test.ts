import { describe, it, expect } from "vitest";
import { parseJsonLoose } from "../src/engine/llm.js";

describe("parseJsonLoose", () => {
  it("parses plain JSON", () => {
    expect(parseJsonLoose('{"choice":"redis","confidence":0.8}')).toEqual({ choice: "redis", confidence: 0.8 });
  });

  it("strips a ```json fence", () => {
    const text = '```json\n{"choice":"accept","ruleIds":["r1"]}\n```';
    expect(parseJsonLoose(text)).toEqual({ choice: "accept", ruleIds: ["r1"] });
  });

  it("strips a fence without a language tag", () => {
    expect(parseJsonLoose('```\n[{"text":"a"}]\n```')).toEqual([{ text: "a" }]);
  });

  it("extracts JSON surrounded by prose", () => {
    const text = 'Sure! Here is my answer: {"choice":"no","confidence":0.4} Let me know if you need more.';
    expect(parseJsonLoose(text)).toEqual({ choice: "no", confidence: 0.4 });
  });

  it("extracts JSON surrounded by prose that has no brackets", () => {
    const text = "Based on the decisions I saw, the answer is\n{\"choice\":\"yes\"}\nThanks.";
    expect(parseJsonLoose(text)).toEqual({ choice: "yes" });
  });

  it("parses a top-level array", () => {
    expect(parseJsonLoose('[{"text":"prefer existing libs","sourceIndexes":[0,1]}]')).toEqual([
      { text: "prefer existing libs", sourceIndexes: [0, 1] },
    ]);
  });

  it("parses an array surrounded by prose", () => {
    expect(parseJsonLoose('Rules:\n[1,2,3]\nDone.')).toEqual([1, 2, 3]);
  });

  it("does not get confused by braces and brackets inside strings", () => {
    const text = 'Answer: {"text":"use {x} and } then ] here","n":2} trailing {';
    expect(parseJsonLoose(text)).toEqual({ text: "use {x} and } then ] here", n: 2 });
  });

  it("handles escaped quotes inside strings when balancing", () => {
    const text = 'prefix {"q":"he said \\"hi } there\\"","ok":true} suffix';
    expect(parseJsonLoose(text)).toEqual({ q: 'he said "hi } there"', ok: true });
  });

  it("handles nested objects and arrays", () => {
    const text = 'x {"a":{"b":[1,{"c":"d"}]}} y';
    expect(parseJsonLoose(text)).toEqual({ a: { b: [1, { c: "d" }] } });
  });

  it("returns undefined for garbage", () => {
    expect(parseJsonLoose("totally not json")).toBeUndefined();
    expect(parseJsonLoose("")).toBeUndefined();
    expect(parseJsonLoose("   \n  ")).toBeUndefined();
    expect(parseJsonLoose("{unclosed")).toBeUndefined();
    expect(parseJsonLoose("[[[")).toBeUndefined();
    expect(parseJsonLoose("}}}")).toBeUndefined();
    expect(parseJsonLoose("{not: json}")).toBeUndefined();
  });

  it("returns undefined for non-string input and never throws", () => {
    const weird: unknown[] = [undefined, null, 42, {}, [], true];
    for (const v of weird) {
      expect(() => parseJsonLoose(v as string)).not.toThrow();
      expect(parseJsonLoose(v as string)).toBeUndefined();
    }
  });

  it("never throws on pathological input", () => {
    const inputs = ["```", "```json", "{".repeat(5000), '"', '{"a":', "\\", "]" + "[".repeat(100)];
    for (const s of inputs) {
      expect(() => parseJsonLoose(s)).not.toThrow();
    }
  });

  // Judgment call: prose containing a bracket before the real JSON. The current implementation
  // takes the first balanced [...] or {...}, so "[based on 3 decisions]" wins and parses to undefined.
  it("finds the JSON even when prose before it contains a bracketed aside", () => {
    const text = 'Rules [based on 3 decisions]:\n[{"text":"prefer existing libraries"}]';
    expect(parseJsonLoose(text)).toEqual([{ text: "prefer existing libraries" }]);
  });
});
