import { mkdirSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { autoCommand } from "../../src/cli/auto.js";
import { settle } from "../../src/engine/behaviour/ledger.js";
import { kindRows, longDetail } from "../../src/ui/kinds.js";
import { switchCommand } from "../../src/ui/switch.js";
import { parseUiKind, UI_KINDS } from "../../src/ui/words.js";
import { v3Mode } from "../../src/v3/trust.js";
import { tempHome } from "../cli/helpers.js";
import { calls, readyPrompts, setUp } from "./seed.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

const fresh = () => {
  t = tempHome();
  mkdirSync(t.env.personifyDir, { recursive: true });
  return setUp(t.env);
};
const row = (store: ReturnType<typeof setUp>, ui: string) => kindRows(store, t.env.personifyDir).find((r) => r.ui === ui)!;

describe("one list of kinds", () => {
  it("shows 13 kinds, all Learning with nothing seen", () => {
    const store = fresh();
    const rows = kindRows(store, t.env.personifyDir);
    expect(rows.map((r) => r.ui)).toEqual([...UI_KINDS]);
    expect(rows.map((r) => r.state)).toEqual(Array(13).fill("Learning"));
    expect(row(store, "done").detail).toBe("0 of 30");
    store.close();
  });

  it("takes plain names in any case", () => {
    expect(parseUiKind("Done Check")).toBe("done");
    expect(parseUiKind("PROMPTS")).toBe("prompts");
    expect(parseUiKind("error handling")).toBe("errors");
    expect(parseUiKind("kind:testing")).toBeUndefined();
  });

  it("goes Learning, Ready, On, then Paused when it drifts", () => {
    const store = fresh();
    calls(store, "scope", 9);
    expect(row(store, "scope")).toMatchObject({ state: "Learning", detail: "9 of 30" });
    calls(store, "testing", 31, 20);
    expect(row(store, "tests")).toMatchObject({ state: "Learning", detail: "right 20 of 31, needs 85%+" });
    expect(longDetail(row(store, "tests"))).toBe("right 20 of 31 lately, 30 seen, needs 30 and 85%+");
    calls(store, "naming", 33, 31);
    expect(row(store, "naming")).toMatchObject({ state: "Ready", detail: "right 31 of 33" });
    store.close();

    expect(switchCommand("on", ["Naming"], t.env)).toMatchObject({ code: 0, lines: [expect.stringContaining("On: Naming (right 31 of 33)"), expect.stringContaining("personify off naming")] });
    const again = setUp(t.env);
    expect(row(again, "naming").state).toBe("On");
    calls(again, "naming", 33, 10);
    expect(row(again, "naming").state).toBe("Paused");
    again.close();

    expect(switchCommand("off", ["naming"], t.env).lines[0]).toContain("Off: Naming");
    const last = setUp(t.env);
    expect(row(last, "naming").state).toBe("Learning");
    expect(v3Mode(last, "naming")).toBe("shadow");
    last.close();
  });

  it("refuses what isn't ready, and says how far it is", () => {
    const store = fresh();
    calls(store, "done", 9);
    store.close();
    expect(switchCommand("on", ["done"], t.env)).toEqual({ code: 1, lines: ["Done check isn't ready yet: 9 of 30. It keeps learning: nothing changes for your agent. See: personify status"] });
    expect(switchCommand("on", ["risk"], t.env).lines[0]).toBe("Risk is always your call, so it can't be turned on.");
    expect(switchCommand("on", ["bogus"], t.env).lines[0]).toContain('There\'s no kind called "bogus"');
    expect(switchCommand("on", [], t.env).code).toBe(1);
    expect(switchCommand("on", ["all"], t.env).lines[0]).toContain("Nothing is ready");
  });

  it("permission prompts are one kind; `on all` and `auto off` switch everything", () => {
    const store = fresh();
    readyPrompts(t.env);
    calls(store, "naming", 33);
    expect(row(store, "prompts")).toMatchObject({ state: "Ready", detail: "right 60 of 60" });
    store.close();
    const on = switchCommand("on", ["all"], t.env);
    expect(on.lines.join("\n")).toContain("On: Permission prompts");
    expect(on.lines.join("\n")).toContain("On: Naming");
    expect(autoCommand([], t.env).lines.join("\n")).toMatch(/routine commands and edits +ON/);
    expect(switchCommand("off", [], t.env, true).lines[0]).toBe("Off: Permission prompts, Naming. It's back to asking you.");
    const after = setUp(t.env);
    expect(row(after, "prompts").state).toBe("Ready");
    after.close();
  });

  it("the old names still work, said in plain words", () => {
    const store = fresh();
    readyPrompts(t.env);
    calls(store, "testing", 33);
    store.close();
    expect(switchCommand("on", ["ask_or_proceed"], t.env, true)).toEqual({ code: 0, lines: ["On: Permission prompts. Turn off: personify off prompts"] });
    expect(switchCommand("on", ["kind:testing"], t.env, true).lines[0]).toContain("On: Tests");
    expect(switchCommand("on", ["destructive"], t.env, true).code).toBe(1);
    expect(switchCommand("off", ["ask_or_proceed"], t.env, true).lines[0]).toBe("Off: Permission prompts. It's back to asking you.");
  });

  it("an undone send-back marks the done check Paused", () => {
    const store = fresh();
    store.setBehaviourMode("done_ness", "", "auto");
    store.upsertBehaviour({ id: "b1", behaviour: "done", category: "done_ness", sessionId: "s", ts: "2026-01-01T00:00:00Z", outcome: "pending", threshold: 0.9, live: true, auto: true, p: 0.95 });
    expect(settle(store, "b1", "undone")).toBe("done_ness");
    expect(row(store, "done").state).toBe("Paused");
    store.close();
  });
});
