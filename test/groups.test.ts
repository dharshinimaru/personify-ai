import { describe, it, expect } from "vitest";
import { groupCounts, objectionGroup } from "../src/engine/groups.js";
import type { Decision } from "../src/shared/schema.js";

function decision(over: Partial<Decision> & { id: string }): Decision {
  return {
    userId: "user-default",
    timestamp: "2026-01-01T00:00:00.000Z",
    source: "history",
    type: "scope",
    context: { stack: [], phase: "unknown" },
    options: [],
    outcome: { status: "kept" },
    ...over,
  };
}

describe("objectionGroup: accepts and choices are 'none'", () => {
  it("an accept is 'none', even when the chosen text looks like a reject", () => {
    expect(
      objectionGroup(decision({ id: "acc", signal: "accept", chosen: "accept", proposed: "Bash: npm test" })),
    ).toBe("none");
    expect(
      objectionGroup(decision({ id: "acc2", signal: "accept", chosen: "interrupted", proposed: "Edit: a.ts" })),
    ).toBe("none");
  });

  it("a multiple-choice answer (>= 2 options) is 'none', even with a reject-looking chosen", () => {
    const options = ["Redis", "In-memory"];
    expect(objectionGroup(decision({ id: "c1", signal: "answer", options, chosen: "Redis" }))).toBe("none");
    expect(objectionGroup(decision({ id: "c2", signal: "answer", options, chosen: "interrupted" }))).toBe("none");
    expect(objectionGroup(decision({ id: "c3", signal: "answer", options, chosen: "reject" }))).toBe("none");
  });
});

describe("objectionGroup: 'action' rejects", () => {
  it.each(["interrupted", "  Interrupted ", "INTERRUPTED"])("chosen %j on a correction is 'action'", (chosen) => {
    expect(
      objectionGroup(decision({ id: "i", signal: "correction", chosen, proposed: "Bash: npm test" })),
    ).toBe("action");
  });

  it.each(["reject", " REJECT ", "Reject"])("chosen %j on a correction is 'action'", (chosen) => {
    expect(objectionGroup(decision({ id: "r", signal: "correction", chosen, proposed: "Edit: a.ts" }))).toBe("action");
  });

  it("a red-line proposal rejected with chosen 'accept' is 'action'", () => {
    expect(
      objectionGroup(
        decision({ id: "rl", signal: "correction", proposed: "Bash: security dump-keychain", chosen: "accept" }),
      ),
    ).toBe("action");
  });

  it("other red-line proposals (ssh key read) are 'action' as well", () => {
    expect(
      objectionGroup(decision({ id: "rl2", signal: "correction", proposed: "Read: id_ed25519", chosen: "use redis" })),
    ).toBe("action");
  });
});

describe("objectionGroup: 'result' rejects", () => {
  it("an ordinary correction is 'result'", () => {
    expect(
      objectionGroup(decision({ id: "c", signal: "correction", proposed: "Edit: cache.ts", chosen: "use redis instead" })),
    ).toBe("result");
  });

  it("a revert is 'result'", () => {
    expect(
      objectionGroup(decision({ id: "rv", signal: "revert", proposed: "Edit: cache.ts", chosen: "revert that" })),
    ).toBe("result");
  });

  it("a 'no' answer to a question with no options is 'result'", () => {
    expect(objectionGroup(decision({ id: "no", signal: "answer", options: [], chosen: "no" }))).toBe("result");
  });

  it("a reject-style answer with a single option is 'result' (not a choice)", () => {
    expect(objectionGroup(decision({ id: "one", signal: "answer", options: ["Redis"], chosen: "no" }))).toBe("result");
  });

  it("a text answer with no options and a real alternative is 'result'", () => {
    expect(
      objectionGroup(decision({ id: "alt", signal: "answer", options: [], chosen: "use postgres" })),
    ).toBe("result");
  });
});

describe("groupCounts", () => {
  it("counts each group and sums to the number of decisions", () => {
    const ds = [
      decision({ id: "1", signal: "accept", chosen: "accept" }),
      decision({ id: "2", signal: "correction", chosen: "interrupted", proposed: "Bash: npm test" }),
      decision({ id: "3", signal: "correction", proposed: "Bash: security dump-keychain", chosen: "accept" }),
      decision({ id: "4", signal: "correction", proposed: "Edit: cache.ts", chosen: "use redis instead" }),
      decision({ id: "5", signal: "answer", options: ["Redis", "In-memory"], chosen: "Redis" }),
      decision({ id: "6", signal: "answer", options: [], chosen: "no" }),
    ];
    expect(groupCounts(ds)).toEqual({ action: 2, result: 2, none: 2 });
    const c = groupCounts(ds);
    expect(c.action + c.result + c.none).toBe(ds.length);
  });

  it("returns zeros for no decisions", () => {
    expect(groupCounts([])).toEqual({ action: 0, result: 0, none: 0 });
  });
});
