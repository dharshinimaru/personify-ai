import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { forgetRepo } from "../../src/cli/forget.js";
import { scriptedPrompter } from "../../src/cli/io.js";
import { sessionAuditCommand } from "../../src/cli/sessionAuditCmd.js";
import { reviewCommand } from "../../src/cli/v3Cmds.js";
import { openStore, type Store } from "../../src/daemon/store.js";
import { auditFile, auditLines, saveAudit, sessions } from "../../src/ui/audit.js";
import { INIT_AT } from "../../src/v3/autonomy.js";
import type { V3Record } from "../../src/v3/record.js";
import { tempHome } from "../cli/helpers.js";
import { calls, setUp } from "./seed.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

const at = (min: number): string => new Date(2026, 0, 10, 14, 2 + min).toISOString();
const NOW = new Date(2026, 0, 10, 18, 0);

const record = (id: string, min: number, o: Partial<V3Record>): V3Record => ({
  id, kind: "scope", repo: "LifeQuest", sessionId: "s1", agent: "claude_code", ts: at(min), context: "ran: npm test", features: {}, options: ["proceed", "check"], source: "live", weight: 2, event: "pre_tool", outcome: "proceed", confidence: 0.9, pCheck: 0.1, ...o,
});

function setup(): Store {
  t = tempHome();
  const store = setUp(t.env);
  store.setKv(INIT_AT, at(-60));
  store.upsertTask({ id: "task_s1", sessionId: "s1", agent: "claude_code", goal: "add the journal export\n+ also rename it", definitionOfDone: [], outOfScope: [], confirmedByUser: false, startedAt: at(0) });
  return store;
}

const render = (store: Store): string => auditLines(store, sessions(store)[0]!, { now: NOW, dir: t.env.personifyDir, latest: true }).join("\n");
const fits = (text: string): void => expect(text.split("\n").filter((l) => l.length > 80)).toEqual([]);

describe("session audit", () => {
  it("an empty session: nothing it stepped into", () => {
    const store = setup();
    store.upsertV3(record("r1", 0, {}));
    store.upsertV3(record("r2", 1, {}));
    const out = render(store);
    fits(out);
    expect(out).toMatchSnapshot();
    store.close();
  });

  it("a learning session", () => {
    const store = setup();
    store.upsertV3(record("r1", 0, {}));
    store.upsertV3(record("hold", 7, { outcome: "hold", context: "ran: git push --force origin main", reason: "red line: force push", pCheck: undefined }));
    store.upsertV3(record("w1", 18, { outcome: "steer", shadow: true, context: "edited: src/journal.ts", choice: "proceed", pCheck: 0.92 }));
    store.upsertV3(record("w2", 29, { outcome: "steer", shadow: true, kind: "dependency", context: "ran: npm install zod", choice: "check", pCheck: 0.95 }));
    store.upsertV3(record("w3", 45, { outcome: "ask", shadow: true, unsure: true, kind: "naming", context: "ran: mv a.ts b.ts", pCheck: 0.5 }));
    store.insertEvent({ id: "p", agent: "claude_code", kind: "post_tool", sessionId: "s1", cwd: "/w", timestamp: at(8), tool: { name: "Bash", input: { command: "git push --force origin main" } } });
    const out = render(store);
    fits(out);
    expect(out).toContain('Task: "add the journal export"');
    expect(out).toContain("you approved it");
    expect(out).toContain("not known yet");
    expect(out).toMatchSnapshot();
    store.close();
  });

  it("an 'on' session with holds, steers and send-backs", () => {
    const store = setup();
    calls(store, "naming", 40, 38);
    store.setBehaviourMode("v3:naming", "", "auto");
    store.upsertV3(record("hold", 1, { outcome: "hold", context: "ran: rm -rf build", reason: "red line: delete files", pCheck: undefined }));
    store.upsertV3(record("s", 5, { outcome: "steer", kind: "naming", context: "ran: mv src/a.ts src/b.ts", choice: "check", pCheck: 0.97, features: { rule: "abc" } }));
    store.upsertV3(record("x:sentback", 20, { event: "stop", outcome: "steer", kind: "done", context: "stopped the agent from finishing", reason: "sent back before finishing", pCheck: undefined }));
    const out = render(store);
    fits(out);
    expect(out).toContain("held 1 · steered 1 · sent back 1");
    expect(out).toContain("Rules and red lines it used: 2");
    expect(out).toContain("for Naming");
    expect(out).toMatchSnapshot();
    store.close();
  });

  it("lists sessions, saves the file, opens it, and forgetting the repo removes it", async () => {
    const store = setup();
    store.upsertV3(record("hold", 1, { outcome: "hold", context: "ran: git push -f", reason: "red line: force push", pCheck: undefined }));
    store.upsertV3(record("old", -3000, { sessionId: "s0", repo: "other" }));
    saveAudit(store, t.env.personifyDir, "s1", NOW);
    const file = auditFile(t.env.personifyDir, "s1");
    expect(readFileSync(file, "utf8")).toContain("red line: force push");
    store.close();

    const list = sessionAuditCommand(["--list"], t.env, { now: NOW }).lines;
    expect(list).toMatchSnapshot();
    expect(list.join("\n")).toMatch(/1 {2}14:03 .*Claude Code {2}LifeQuest .*held 1/);
    expect(list.join("\n")).toMatch(/2 {2}Jan 8 .*other/);
    expect(list.every((l) => l.length <= 80)).toBe(true);
    expect(sessionAuditCommand([], t.env, { now: NOW }).lines.join("\n")).toContain("personify review --session");
    expect(sessionAuditCommand(["2"], t.env, { now: NOW }).lines.join("\n")).toContain("--session s0");
    expect(sessionAuditCommand(["9"], t.env, { now: NOW }).code).toBe(1);
    expect(sessionAuditCommand(["nope"], t.env, { now: NOW }).code).toBe(1);
    const opened: string[] = [];
    expect(sessionAuditCommand(["--open"], t.env, { now: NOW, open: (f) => void opened.push(f) }).code).toBe(0);
    expect(opened).toEqual([file]);
    const io = scriptedPrompter(["q"]);
    expect(await reviewCommand(["--session"], t.env, io)).toBe(0);

    await forgetRepo(t.env, scriptedPrompter([]), "LifeQuest", { yes: true });
    expect(existsSync(file)).toBe(false);
    const after = openStore(t.env.dbPath);
    expect(sessions(after).map((s) => s.id)).toEqual(["s0"]);
    after.close();
  });
});
