import { afterEach, describe, expect, it } from "vitest";
import { reportCommand } from "../src/cli/away.js";
import { EVAL_KEY, summarizeKind, type EvalSummary, type Pair } from "../src/cli/evalStats.js";
import { proofLines } from "../src/cli/proof.js";
import { openStore } from "../src/daemon/store.js";
import { tempHome } from "./cli/helpers.js";

const pairs = (n: number, p: number, b: number): Pair[] => Array.from({ length: n }, (_, i) => ({ session: `s${i % 5}`, p, py: i % 10 !== 0, held: false, b, by: i % 10 !== 0 }));

const summary: EvalSummary = {
  ranAt: "2026-12-01T10:00:00Z",
  personifyModel: "m",
  baselineModel: "m",
  kinds: [summarizeKind("permission", pairs(40, 0.95, 0.99), 100, 0.9), summarizeKind("done", pairs(40, 0.5, 0.2), 50, 0.1), summarizeKind("question", pairs(3, 0.95, 0.95), 9, null)],
};

let t: ReturnType<typeof tempHome> | undefined;
afterEach(() => t?.cleanup());

describe("the Proof block", () => {
  it("shows both sides per kind, says when there is not enough, and appears in the report", () => {
    t = tempHome();
    const store = openStore(t.env.dbPath);
    expect(proofLines(store).join("\n")).toContain("Not measured yet");
    store.setKv(EVAL_KEY, JSON.stringify(summary));
    const text = proofLines(store).join("\n");
    expect(text).toContain("measured 2026-12-01");
    expect(text).toMatch(/permission prompts +Matches you 90% when it acts \(40\), a generic agent with your notes 90% \(40\)/);
    expect(text).toMatch(/done claims +Not sure enough to act on any of 40, a generic agent with your notes never sure enough to act/);
    expect(text).toMatch(/agent questions +not enough data yet \(3 of 30 test cases\)/);
    expect(text).toContain("Rework");
    store.close();
    expect(reportCommand([], t.env).lines.join("\n")).toContain("Matches you 90% when it acts (40)");
  });
});
