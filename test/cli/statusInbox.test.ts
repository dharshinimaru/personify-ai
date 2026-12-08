import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonControl } from "../../src/cli/daemonControl.js";
import { inboxLines } from "../../src/cli/inbox.js";
import { ensureShadowMode } from "../../src/cli/init.js";
import { statusLines } from "../../src/cli/status.js";
import { openStore } from "../../src/daemon/store.js";
import type { Decision } from "../../src/shared/schema.js";
import { tempHome } from "./helpers.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

const down: DaemonControl = { isUp: async () => false, start: async () => ({ started: false }), stop: async () => ({ stopped: false }) };
const up: DaemonControl = { ...down, isUp: async () => true };

const dec = (id: string, over: Partial<Decision> = {}): Decision => ({
  id, userId: "local", timestamp: "2026-03-01T10:00:00Z", source: "live", type: "scope",
  context: { stack: [], phase: "unknown" }, options: [], proposed: "add a cache layer", outcome: { status: "pending" }, ...over,
});

describe("status", () => {
  it("is read-only and does not create a database when nothing is set up", async () => {
    t = tempHome();
    const out = (await statusLines(t.env, down)).join("\n");
    expect(out).toContain("Nothing learned yet");
    expect(out).toContain("not running");
    const { existsSync } = await import("node:fs");
    expect(existsSync(t.env.dbPath)).toBe(false);
  });

  it("leads with progress in plain words, then the details, with no accuracy claims", async () => {
    t = tempHome();
    const store = openStore(t.env.dbPath);
    ensureShadowMode(store);
    store.saveSettings({ userId: "local", confidenceThreshold: 0.9, preferAskOverGuess: true, redLines: [{ kind: "action", action: "credential_access" }, { kind: "action", action: "force_push" }], escalation: { desktop: true }, shareAnonymousDecisions: false, includedRepos: ["/r"] });
    store.upsertRule({ id: "r1", text: "x", decisionType: "scope", scope: { kind: "global" }, timesSeen: 3, strength: "strong", lastSeen: "2026-01-01T00:00:00Z", sourceDecisionIds: [], confirmedByUser: true, active: true });
    store.upsertDecision(dec("d1", { source: "history" }));
    store.close();
    const lines = await statusLines(t.env, up);
    const out = lines.join("\n");
    expect(lines[1]).toBe("Not enough sessions yet (0 of 20 in each arm)");
    expect(lines[3]).toMatch(/^  Permission prompts {3}WATCHING {3}░{10}  0 of 50 answered prompts$/);
    for (const title of ["Done check", "Questions", "Catching work"]) expect(out).toMatch(new RegExp(`${title} +WATCHING +░{10}`));
    expect(out.indexOf("Catching work")).toBeLessThan(out.indexOf("\nDetails"));
    expect(out).toContain("running on 127.0.0.1");
    expect(out).toContain("1 rule: 1 strong");
    expect(out.match(/WATCHING +0 decisions|WATCHING +1 decisions/g)).toHaveLength(6);
    expect(out).toContain("credential access (always on), force push");
    expect(out).not.toMatch(/shadow|escalat|drift|inject|promot|labell|would[- ]act|decision type/i);
    expect(out).not.toMatch(/accura|\d+%/i);
  });

  it("labels any live agreement as early and shows its sample size", async () => {
    t = tempHome();
    const store = openStore(t.env.dbPath);
    store.upsertAutonomy({ decisionType: "scope", mode: "shadow", sampleSize: 8, liveAccuracy: 0.75 });
    store.close();
    expect((await statusLines(t.env, down)).join("\n")).toMatch(/live agreement 75% over 8 checks \(early, not validated\)/);
  });
});

describe("status progress", () => {
  const rec = (i: number, over: object = {}) => ({ ts: new Date(Date.now() - (100 - i) * 60_000).toISOString(), type: "ask_or_proceed", tool: "Bash", p: 0.97, threshold: 0.9, outcome: "accepted", live: false, mode: "default", ...over });
  const write = (rows: object[]) => writeFileSync(join(t.env.personifyDir, "permission-log.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const setUp = (mode?: "auto") => {
    const store = openStore(t.env.dbPath);
    ensureShadowMode(store);
    if (mode) store.upsertAutonomy({ decisionType: "ask_or_proceed", mode, sampleSize: 60 });
    store.close();
  };
  const status = async () => (await statusLines(t.env, down)).join("\n");

  it("counts live prompts once your history covers the rest", async () => {
    t = tempHome();
    setUp();
    write([...Array.from({ length: 50 }, (_, i) => rec(i, { source: "replay" })), ...Array.from({ length: 7 }, (_, i) => rec(50 + i))]);
    const out = await status();
    expect(out).toMatch(/Permission prompts {3}WATCHING {3}███████░░░  7 of 10 live prompts · 100% right so far/);
    expect(out).toContain("You'll get a notification when it's ready.");
  });

  it("reports the kind your prompts mostly are, by name", async () => {
    t = tempHome();
    setUp();
    write(Array.from({ length: 20 }, (_, i) => rec(i, { type: "library_choice", source: "replay" })));
    const out = await status();
    expect(out).toContain("20 of 50 answered prompts");
    expect(out).toContain("(package and library commands)");
  });

  it("says READY with the command", async () => {
    t = tempHome();
    setUp();
    write([...Array.from({ length: 50 }, (_, i) => rec(i, { source: "replay" })), ...Array.from({ length: 10 }, (_, i) => rec(50 + i))]);
    expect(await status()).toContain("Permission prompts   READY · run: personify auto on ask_or_proceed");
  });

  it("when on, says how many it answered this week and how many were undone", async () => {
    t = tempHome();
    setUp("auto");
    write([rec(1, { live: true, auto: true }), rec(2, { live: true, auto: true }), rec(3, { live: true, auto: true, outcome: "rejected" })]);
    expect(await status()).toContain("Permission prompts   ON · answered 3 for you this week · 1 undone");
  });
});

describe("inbox: would have answered", () => {
  const rec = (over: object) => ({ ts: "2026-03-01T10:00:00Z", type: "ask_or_proceed", tool: "Bash", what: "Bash: git add", p: 0.95, threshold: 0.9, outcome: "accepted", live: false, mode: "default", ...over });
  const write = (rows: object[]) => writeFileSync(join(t.env.personifyDir, "permission-log.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

  it("shows what the agent wanted, the guess with confidence, your answer, and whether the guess was right", () => {
    t = tempHome();
    const store = openStore(t.env.dbPath);
    ensureShadowMode(store);
    store.close();
    write([
      rec({ ts: "2026-03-01T10:00:00Z" }),
      rec({ ts: "2026-03-01T10:01:00Z", what: "Bash: rm", p: 0.2, outcome: "rejected" }),
      rec({ ts: "2026-03-01T10:02:00Z", what: "Bash: sed -i", p: 0.95, outcome: "rejected" }),
      rec({ ts: "2026-03-01T10:03:00Z", what: "Edit: a.ts", p: 0.3, outcome: "accepted" }),
    ]);
    const out = inboxLines(t.env).join("\n");
    expect(out).toContain("What it would have answered (it only watched) (4)");
    expect(out).toContain("Bash: git add → guessed: yes (95%) → you: yes → ✓");
    expect(out).toContain("Bash: rm → guessed: no (80%) → you: no → ✓");
    expect(out).toContain("Bash: sed -i → guessed: yes (95%) → you: no → ✗");
    expect(out).toContain("Edit: a.ts → guessed: no (70%) → you: yes → ✗");
    expect(out.indexOf("Edit: a.ts")).toBeLessThan(out.indexOf("Bash: git add")); // newest first
  });

  it("hides entries with no description, replayed history, self-approved modes and live answers", () => {
    t = tempHome();
    const store = openStore(t.env.dbPath);
    ensureShadowMode(store);
    store.close();
    write([rec({ what: undefined }), rec({ what: "Bash: replayed", source: "replay", mode: undefined }), rec({ what: "Bash: auto mode", mode: "auto" }), rec({ what: "Bash: live", live: true, auto: true }), rec({ what: "Bash: kept" })]);
    const out = inboxLines(t.env).join("\n");
    expect(out).toContain("(1)");
    expect(out).toContain("Bash: kept");
    for (const hidden of ["replayed", "auto mode", "Bash: live"]) expect(out).not.toContain(hidden);
  });

  it("does not list store shadow-log records as decisions, in the inbox or in status counts", async () => {
    t = tempHome();
    const store = openStore(t.env.dbPath);
    ensureShadowMode(store);
    store.upsertDecision(dec("shadow:e1", { chosen: "reject", chosenBy: "model_shadow", proposed: "Bash: git add" }));
    store.upsertDecision(dec("shadow:e2", { type: "done_ness", chosenBy: "model_shadow", proposed: undefined }));
    store.close();
    expect(inboxLines(t.env).join("\n")).not.toMatch(/reject|done ness/);
    expect((await statusLines(t.env, down)).join("\n")).toContain("0 decision records");
  });
});

describe("inbox", () => {
  it("says so when empty or unset", () => {
    t = tempHome();
    expect(inboxLines(t.env).join("\n")).toContain("Run `personify init`");
  });

  it("separates waiting, answered, shadow, and drift; ignores history", () => {
    t = tempHome();
    const store = openStore(t.env.dbPath);
    store.upsertDecision(dec("hist", { source: "history", chosen: "ok", chosenBy: "user" }));
    store.upsertDecision(dec("wait", { proposed: "delete the migrations folder" }));
    store.upsertDecision(dec("auto", { chosen: "use the stdlib", chosenBy: "model_auto" }));
    store.insertDriftEvent({ id: "dr", taskId: "t", sessionId: "s", step: 3, score: 0.2, summary: "started refactoring unrelated module", action: "redirected", timestamp: "2026-03-02T00:00:00Z", userVerdict: "real_drift" });
    store.close();
    const out = inboxLines(t.env).join("\n");
    expect(out).toMatch(/Waiting for you \(1\)[\s\S]*delete the migrations folder/);
    expect(out).toMatch(/Answered for you \(1\)[\s\S]*use the stdlib/);
    expect(out).toMatch(/would have answered[^\n]*\(0\)\n\s+Nothing yet/);
    expect(out).toMatch(/Went off course \(1\)[\s\S]*redirected: started refactoring/);
    expect(out).toContain("[real drift]");
    expect(out).not.toContain("hist");
  });
});
