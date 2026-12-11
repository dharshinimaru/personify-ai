/** `personify me`: one screen of the person's judgment, each line with the number of decisions behind it. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli/index.js";
import { meCommand, meLines } from "../../src/persona/me.js";
import type { V3Record } from "../../src/v3/record.js";
import type { DecisionKind } from "../../src/v3/taxonomy.js";
import { tempHome } from "../cli/helpers.js";
import { setUp } from "../ui/seed.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => {
  vi.restoreAllMocks();
  t?.cleanup();
});

let n = 0;
const many = (count: number, kind: DecisionKind, choice: "proceed" | "check" | undefined, over: Partial<V3Record> = {}): V3Record[] =>
  Array.from({ length: count }, () => ({ id: `me${++n}`, kind, ts: "2026-06-10T08:00:00.000Z", context: "ran: x", features: {}, options: ["proceed", "check"], ...(choice ? { choice } : {}), source: "review" as const, weight: 3, ...over }));

const situation = (stage: "prototype" | "production"): NonNullable<V3Record["situation"]> => ({ taskType: "feature", language: "typescript", framework: "none", step: 1, minutes: 1, filesChanged: 0, testsRun: false, pendingFiles: 1, pendingLines: 5, away: false, stage, deadline: false });

const RECORDS = [
  ...many(12, "scope", "check"),
  ...many(1, "scope", "proceed", { why: "small is easier to review" }),
  ...many(8, "dependency", "check", { situation: situation("production") }),
  ...many(3, "dependency", "proceed", { situation: situation("prototype") }),
  ...many(1, "dependency", undefined, { condition: { features: ["stage"], text: "if it's a prototype", at: "2026-06-10T08:00:00.000Z", from: "answer" } }),
  ...many(4, "testing", "proceed"),
  ...many(2, "testing", "proceed", { after: { status: "reverted", by: "user", lines: 10, kept: 0, userCommits: 1, agentCommits: 0, at: "2026-06-11T08:00:00.000Z" } }),
  ...many(3, "git", "check"),
  ...many(3, "git", "proceed"),
  ...many(2, "naming", "check"),
];

describe("personify me", () => {
  it("says how they decide, with the evidence on every line", () => {
    const out = meLines(RECORDS, [{ kind: "action", action: "force_push" }, { kind: "action", action: "db_migration" }]);
    expect(out.join("\n")).toMatchInlineSnapshot(`
      "How you decide (from 38 decisions, 1 with your reasons)
        Scope           You keep changes small and to the task. Firm (12 of 13).
        Risk            Force pushes, migrations: always your call (your red lines).
        Dependencies    You avoid adding or changing dependencies; not on prototypes (3 of 3).
                        Leaning (8 of 11). It depends on: prototype or production.
        Tests           You let it decide what to test and run. Leaning (6 of 6). You later undid
                        2 of 2 you let through.
        Git             It varies: you want to be asked before git changes like this in 3 of 6.
      Not sure yet: Permission prompts (0), Done check (0), Approach (0), Docs (0), Error
      handling (0), Naming (2), File placement (0), Check-ins (0). Fewer than 5 examples each.

      From your own answers, on this Mac. Nothing on this screen is sent anywhere."
    `);
    for (const l of out) expect(l.length, l).toBeLessThanOrEqual(92);
  });

  it("says nothing it can't back up", () => {
    const out = meLines([], []).join("\n");
    expect(out).toContain("from 0 decisions, 0 with your reasons");
    expect(out).toContain("Not sure yet: Permission prompts (0)");
    expect(out).not.toMatch(/Firm|Leaning/);
  });

  it("is `personify me` and `personify dev persona`", async () => {
    t = tempHome();
    expect(meCommand(t.env).code).toBe(1);
    vi.stubEnv("HOME", t.env.home);
    const store = setUp(t.env);
    for (const r of RECORDS) store.upsertV3(r);
    store.close();
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
    expect(await main(["me"])).toBe(0);
    const first = out.splice(0).join("\n");
    expect(first).toContain("How you decide");
    expect(await main(["dev", "persona"])).toBe(0);
    expect(out.join("\n")).toBe(first);
    vi.unstubAllEnvs();
  });
});
