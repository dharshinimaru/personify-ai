import { describe, expect, it } from "vitest";
import { PROMOTION, readyNotice, type TypeStatus } from "../src/daemon/autoAnswer.js";
import { answeredThisWeek, firstAnswerNotice, noteAnswered } from "../src/daemon/firstAnswer.js";

describe("notifications", () => {
  it("ready: how many in a row it matched, and the command", () => {
    const s = { type: "ask_or_proceed", streak: PROMOTION.cleanTail } as TypeStatus;
    expect(readyNotice(s)).toBe("It matched your last 10 answers. Turn it on: personify auto on ask_or_proceed");
  });

  it("first answer: what it answered, why, and how to undo", () => {
    expect(firstAnswerNotice("Bash: npm test", 12, 12)).toBe("Personify answered npm test for you (you approved this 12 of 12 times). Turn it off: personify off prompts.");
    expect(firstAnswerNotice("Edit: src/a.ts", 0, 0)).toBe("Personify answered Edit src/a.ts for you. Turn it off: personify off prompts.");
  });

  it("counts an answer as soon as it is given, and forgets it after a week", () => {
    const kv = new Map<string, string>();
    const store = { getKv: (k: string) => kv.get(k), setKv: (k: string, v: string) => void kv.set(k, v) };
    noteAnswered(store, 0);
    noteAnswered(store, 1000);
    expect(answeredThisWeek(store, 2000)).toHaveLength(2);
    expect(answeredThisWeek(store, 8 * 24 * 3_600_000)).toHaveLength(0);
  });
});
