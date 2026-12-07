import { describe, expect, it, vi } from "vitest";
import { handleEvent } from "../src/daemon/server.js";
import {
  MAX_QUESTION_CHARS,
  NOTIFY_TITLE,
  DEDUPE_WINDOW_MS,
  buildInboxRecord,
  cleanQuestion,
  dedupeKey,
  escalate,
  slackNotify,
  type Notifier,
} from "../src/daemon/escalate.js";
import { openStore } from "../src/daemon/store.js";
import type { EngineHandle } from "../src/daemon/engine.js";
import type { AgentEvent, UserSettings } from "../src/shared/schema.js";

const SID = "sess-esc-1";
const STOP = { session_id: SID, cwd: "/Users/someone/projects/demo", hook_event_name: "Stop", stop_hook_active: false };
const req = (nativeEvent: string, payload: unknown) => ({ agent: "claude_code" as const, nativeEvent, payload });
const event = { id: "e1", agent: "claude_code", kind: "stop", sessionId: SID, timestamp: "", cwd: "/x/demo", repo: "demo" } as AgentEvent;

function recorder() {
  const calls = { desktop: [] as Array<[string, string]>, slack: [] as Array<[string, string]> };
  const notifier: Notifier = {
    desktop: async (t, m) => void calls.desktop.push([t, m]),
    slack: async (u, t) => void calls.slack.push([u, t]),
  };
  return { calls, notifier };
}
const settings = (escalation: UserSettings["escalation"]): UserSettings => ({
  userId: "u1",
  confidenceThreshold: 0.9,
  preferAskOverGuess: true,
  redLines: [],
  escalation,
  shareAnonymousDecisions: false,
  includedRepos: [],
});
const escalating: EngineHandle = async () => ({ action: "escalate", question: "Drop the users table?", decisionId: "dec-1" });
const flush = () => new Promise((r) => setTimeout(r, 10));

describe("inbox store", () => {
  it("inserts, lists, dedupes by id, and resolves", () => {
    const store = openStore(":memory:");
    const rec = buildInboxRecord({ action: "escalate", question: "q?", decisionId: "d1" }, event);
    expect(store.insertInbox(rec)).toBe(true);
    expect(store.insertInbox(rec)).toBe(false);
    expect(store.listInbox()).toEqual([rec]);
    expect(store.listInbox({ status: "open" })).toHaveLength(1);
    expect(store.resolveInbox("d1", "answered")).toBe(true);
    expect(store.resolveInbox("d1", "dismissed")).toBe(false); // already resolved
    expect(store.listInbox({ status: "open" })).toEqual([]);
    const [done] = store.listInbox({ status: "answered" });
    expect(done?.resolvedAt).toBeTruthy();
    expect(store.resolveInbox("missing", "answered")).toBe(false);
    store.close();
  });

  it("stores only the cleaned question, never anything resembling a payload", () => {
    const rec = buildInboxRecord({ action: "escalate", question: "a\u0007b\n\nc", decisionId: "d2" }, event);
    expect(rec.question).toBe("a b c");
    expect(Object.keys(rec).sort()).toEqual(["agent", "createdAt", "decisionId", "id", "question", "repo", "sessionId", "status"]);
  });
});

describe("cleanQuestion", () => {
  it("caps length and tolerates non-strings", () => {
    const out = cleanQuestion("x".repeat(1000));
    expect(out.length).toBe(MAX_QUESTION_CHARS);
    expect(out.endsWith("…")).toBe(true);
    expect(cleanQuestion(undefined)).toBe("");
    expect(cleanQuestion(42)).toBe("");
  });
});

describe("escalation via handleEvent", () => {
  it("writes an inbox record and sends a desktop notification", async () => {
    const store = openStore(":memory:");
    const { calls, notifier } = recorder();
    const res = await handleEvent(req("Stop", STOP), store, { engine: escalating, notifier });
    expect(res).toEqual({ exitCode: 0 }); // agent not blocked; user is pinged
    await flush();
    const [rec] = store.listInbox();
    expect(rec).toMatchObject({ id: "dec-1", sessionId: SID, agent: "claude_code", repo: "demo", question: "Drop the users table?", status: "open" });
    expect(calls.desktop).toEqual([[NOTIFY_TITLE, "Drop the users table? (demo)"]]);
    expect(calls.slack).toEqual([]);
  });

  it("does not notify twice for the same decision", async () => {
    const store = openStore(":memory:");
    const { calls, notifier } = recorder();
    await handleEvent(req("Stop", STOP), store, { engine: escalating, notifier });
    await handleEvent(req("Stop", STOP), store, { engine: escalating, notifier });
    await flush();
    expect(store.listInbox()).toHaveLength(1);
    expect(calls.desktop).toHaveLength(1);
  });

  it("sends Slack when a webhook is configured, and respects desktop=false", async () => {
    const store = openStore(":memory:");
    store.saveSettings(settings({ desktop: false, slackWebhookUrl: "https://hooks.slack.com/services/T/B/x" }));
    const { calls, notifier } = recorder();
    await handleEvent(req("Stop", STOP), store, { engine: escalating, notifier });
    await flush();
    expect(calls.desktop).toEqual([]);
    expect(calls.slack).toHaveLength(1);
    expect(calls.slack[0]![0]).toBe("https://hooks.slack.com/services/T/B/x");
    expect(calls.slack[0]![1]).toContain("Drop the users table?");
  });

  it("does not notify for non-escalate actions", async () => {
    const store = openStore(":memory:");
    const { calls, notifier } = recorder();
    const engine: EngineHandle = async () => ({ action: "answer", answer: "yes", decisionId: "d3" });
    await handleEvent(req("Stop", STOP), store, { engine, notifier });
    await flush();
    expect(store.listInbox()).toEqual([]);
    expect(calls.desktop).toEqual([]);
  });

  it("is not delayed by a slow or failing notifier", async () => {
    const store = openStore(":memory:");
    const slow: Notifier = { desktop: () => new Promise(() => undefined), slack: async () => undefined };
    const t0 = Date.now();
    await handleEvent(req("Stop", STOP), store, { engine: escalating, notifier: slow });
    expect(Date.now() - t0).toBeLessThan(200);

    const store2 = openStore(":memory:");
    const bad: Notifier = { desktop: async () => { throw new Error("no osascript"); }, slack: async () => undefined };
    expect(await handleEvent(req("Stop", STOP), store2, { engine: escalating, notifier: bad })).toEqual({ exitCode: 0 });
    await flush();
    expect(store2.listInbox()).toHaveLength(1);
  });

  it("still notifies when the inbox write fails, and never throws", async () => {
    const store = openStore(":memory:");
    const broken = { ...store, insertInbox: () => { throw new Error("disk"); } };
    const { calls, notifier } = recorder();
    const logs: string[] = [];
    expect(await handleEvent(req("Stop", STOP), broken, { engine: escalating, notifier, log: (m) => logs.push(m) })).toEqual({ exitCode: 0 });
    await flush();
    expect(calls.desktop).toHaveLength(1);
    expect(logs.filter((l) => l.startsWith("inbox write failed"))).toEqual(["inbox write failed: disk"]);
    expect(logs.some((l) => l.startsWith("notify desktop ok"))).toBe(true);
  });

  it("works without a store (notify only)", async () => {
    const { calls, notifier } = recorder();
    await handleEvent(req("Stop", STOP), undefined, { engine: escalating, notifier });
    await flush();
    expect(calls.desktop).toHaveLength(1);
  });

  it("ignores an escalation with no decisionId", async () => {
    const store = openStore(":memory:");
    const { calls, notifier } = recorder();
    await escalate({ action: "escalate", question: "q", decisionId: "" }, event, store, { notifier });
    expect(store.listInbox()).toEqual([]);
    expect(calls.desktop).toEqual([]);
  });
});

describe("slackNotify", () => {
  it("rejects non-https URLs without making a request", async () => {
    const f = vi.spyOn(globalThis, "fetch");
    await expect(slackNotify("http://hooks.example.com/x", "hi")).rejects.toThrow("https");
    await expect(slackNotify("file:///etc/passwd", "hi")).rejects.toThrow("https");
    expect(f).not.toHaveBeenCalled();
    f.mockRestore();
  });

  it("posts JSON {text} to https URLs; rejects on network errors and non-2xx", async () => {
    const f = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    await slackNotify("https://hooks.slack.com/services/a", "hello");
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("https://hooks.slack.com/services/a");
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ text: "hello" });
    f.mockResolvedValue(new Response("no", { status: 404 }));
    await expect(slackNotify("https://hooks.slack.com/services/a", "x")).rejects.toThrow("http 404");
    f.mockRejectedValue(new Error("offline"));
    await expect(slackNotify("https://hooks.slack.com/services/a", "x")).rejects.toThrow("offline");
    f.mockRestore();
  });
});

// ─── one tool call = one inbox row = one notification ─────────────────

const PRE = { session_id: SID, cwd: "/Users/someone/projects/demo", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "security find-generic-password -s test" }, tool_use_id: "toolu_A" };
// Real PermissionRequest payloads carry NO tool_use_id (verified live, Claude Code 2.1.318).
const PERM = { session_id: SID, cwd: "/Users/someone/projects/demo", hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "security find-generic-password -s test" } };
const keychain: EngineHandle = async (e) => ({ action: "escalate", question: "Agent wants keychain access via Bash. Approve?", decisionId: `shadow:${e.id}` });

describe("dedupe", () => {
  it("dedupeKey is stable per (session, tool_use_id) and absent without an id", () => {
    const a = dedupeKey(event, { tool_use_id: "t1" });
    expect(a).toMatch(/^esc:[0-9a-f]{24}$/);
    expect(dedupeKey(event, { tool_use_id: "t1" })).toBe(a);
    expect(dedupeKey(event, { tool_use_id: "t2" })).not.toBe(a);
    expect(dedupeKey({ ...event, sessionId: "other" }, { tool_use_id: "t1" })).not.toBe(a);
    expect(dedupeKey(event, {})).toBeUndefined();
    expect(dedupeKey(event, { tool_use_id: "" })).toBeUndefined();
    expect(dedupeKey(event, null)).toBeUndefined();
  });

  it("PreToolUse then PermissionRequest for one call -> one row, one notification", async () => {
    const store = openStore(":memory:");
    const { calls, notifier } = recorder();
    const logs: string[] = [];
    const deps = { engine: keychain, notifier, log: (m: string) => logs.push(m) };
    await handleEvent(req("PreToolUse", PRE), store, deps);
    const permRes = await handleEvent(req("PermissionRequest", PERM), store, deps);
    await flush();
    expect(permRes).toEqual({ exitCode: 0 });
    expect(store.listInbox()).toHaveLength(1);
    expect(store.listInbox()[0]!.id).toBe(dedupeKey(event, PRE));
    expect(calls.desktop).toHaveLength(1);
    expect(logs.filter((l) => l.startsWith("escalation duplicate suppressed"))).toHaveLength(1);
  });

  it("the same tool_use_id seen twice -> one row (id-based dedupe, any order)", async () => {
    const store = openStore(":memory:");
    const { calls, notifier } = recorder();
    await handleEvent(req("PreToolUse", PRE), store, { engine: keychain, notifier });
    await handleEvent(req("PermissionRequest", { ...PERM, tool_use_id: "toolu_A" }), store, { engine: keychain, notifier });
    await flush();
    expect(store.listInbox()).toHaveLength(1);
    expect(calls.desktop).toHaveLength(1);
  });

  it("two different tool calls -> two rows and two notifications", async () => {
    const store = openStore(":memory:");
    const { calls, notifier } = recorder();
    await handleEvent(req("PreToolUse", PRE), store, { engine: keychain, notifier });
    await handleEvent(req("PreToolUse", { ...PRE, tool_use_id: "toolu_B" }), store, { engine: keychain, notifier });
    await flush();
    expect(store.listInbox()).toHaveLength(2);
    expect(calls.desktop).toHaveLength(2);
  });

  it("keeps the engine's decisionId on the row even though the row id is the dedupe key", async () => {
    const store = openStore(":memory:");
    const { notifier } = recorder();
    await handleEvent(req("PreToolUse", PRE), store, { engine: keychain, notifier });
    const [row] = store.listInbox();
    expect(row!.id).toMatch(/^esc:/);
    expect(row!.decisionId).toMatch(/^shadow:/);
  });

  it("without a tool_use_id, the same question in the same session is suppressed only inside the window", async () => {
    const store = openStore(":memory:");
    const { notifier } = recorder();
    const rec = (age: number) => ({
      ...buildInboxRecord({ action: "escalate", question: "Approve?", decisionId: `d${age}` }, event),
      createdAt: new Date(Date.now() - age).toISOString(),
    });
    store.insertInbox(rec(DEDUPE_WINDOW_MS - 5000));
    const act = { action: "escalate" as const, question: "Approve?", decisionId: "new1" };
    const logs: string[] = [];
    await escalate(act, event, store, { notifier, log: (m) => logs.push(m) }, { nativeEvent: "PermissionRequest", raw: {} });
    expect(store.listInbox()).toHaveLength(1); // inside window: suppressed

    const store2 = openStore(":memory:");
    store2.insertInbox(rec(DEDUPE_WINDOW_MS + 5000));
    await escalate({ ...act, decisionId: "new2" }, event, store2, { notifier }, { nativeEvent: "PermissionRequest", raw: {} });
    expect(store2.listInbox()).toHaveLength(2); // outside window: new row
  });

  it("a different question or session is not a duplicate", async () => {
    const store = openStore(":memory:");
    const { notifier } = recorder();
    await escalate({ action: "escalate", question: "Q1", decisionId: "a" }, event, store, { notifier }, { raw: {} });
    await escalate({ action: "escalate", question: "Q2", decisionId: "b" }, event, store, { notifier }, { raw: {} });
    await escalate({ action: "escalate", question: "Q1", decisionId: "c" }, { ...event, sessionId: "s2" }, store, { notifier }, { raw: {} });
    expect(store.listInbox()).toHaveLength(3);
  });
});

describe("the call is held", () => {
  it("Claude Code PreToolUse escalate -> ask with the question", async () => {
    const res = await handleEvent(req("PreToolUse", PRE), openStore(":memory:"), { engine: keychain, notifier: recorder().notifier });
    expect(JSON.parse(res.stdout!)).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "Agent wants keychain access via Bash. Approve?" },
    });
  });

  it("Claude Code PermissionRequest escalate -> no output", async () => {
    expect(await handleEvent(req("PermissionRequest", PERM), openStore(":memory:"), { engine: keychain, notifier: recorder().notifier })).toEqual({ exitCode: 0 });
  });

  it.each(["preToolUse", "beforeShellExecution"])("Cursor %s escalate -> deny, waiting on the user", async (nativeEvent) => {
    const payload = { conversation_id: "c1", workspace_roots: ["/Users/someone/demo"], hook_event_name: nativeEvent, tool_name: "Shell", tool_input: { command: "security find-generic-password -s test" }, command: "security find-generic-password -s test", cwd: "/Users/someone/demo" };
    const res = await handleEvent({ agent: "cursor", nativeEvent, payload }, openStore(":memory:"), { engine: keychain, notifier: recorder().notifier });
    const msg = "Waiting on the user to approve: Agent wants keychain access via Bash. Approve?";
    expect(JSON.parse(res.stdout!)).toEqual({ permission: "deny", user_message: msg, agent_message: msg });
  });

  it("Codex stays watch-only", async () => {
    expect(await handleEvent({ agent: "codex", nativeEvent: "PreToolUse", payload: PRE }, openStore(":memory:"), { engine: keychain, notifier: recorder().notifier })).toEqual({ exitCode: 0 });
  });
});

describe("notification logging", () => {
  it("logs attempt and ok for each channel, with the inbox id and no question text", async () => {
    const store = openStore(":memory:");
    store.saveSettings(settings({ desktop: true, slackWebhookUrl: "https://hooks.slack.com/services/SECRET" }));
    const { notifier } = recorder();
    const logs: string[] = [];
    await escalate({ action: "escalate", question: "Drop the users table?", decisionId: "d1" }, event, store, { notifier, log: (m) => logs.push(m) }, { nativeEvent: "PreToolUse", raw: { tool_use_id: "t1" } });
    const id = store.listInbox()[0]!.id;
    expect(logs).toContain(`escalation recorded id=${id} via=PreToolUse`);
    expect(logs).toContain(`notify desktop attempt id=${id}`);
    expect(logs).toContain(`notify slack attempt id=${id}`);
    expect(logs.filter((l) => /^notify (desktop|slack) ok id=/.test(l))).toHaveLength(2);
    const all = logs.join("\n");
    expect(all).not.toContain("users table");
    expect(all).not.toContain("SECRET");
  });

  it("logs an error line when a channel fails, and still tries the other", async () => {
    const store = openStore(":memory:");
    store.saveSettings(settings({ desktop: true, slackWebhookUrl: "https://hooks.slack.com/services/SECRET" }));
    const calls: string[] = [];
    const notifier: Notifier = {
      desktop: async () => { throw new Error("osascript exited 1"); },
      slack: async (u) => { calls.push(u); throw new Error(`POST ${u} failed`); },
    };
    const logs: string[] = [];
    await escalate({ action: "escalate", question: "Q", decisionId: "d1" }, event, store, { notifier, log: (m) => logs.push(m) }, { raw: {} });
    expect(logs.some((l) => /^notify desktop error id=\S+ ms=\d+: osascript exited 1$/.test(l))).toBe(true);
    expect(calls).toHaveLength(1);
    const slackErr = logs.find((l) => l.startsWith("notify slack error"))!;
    expect(slackErr).toContain("<url>");
    expect(slackErr).not.toContain("SECRET");
  });

  it("logs 'skipped' when the notifier is not applicable on this platform", async () => {
    const logs: string[] = [];
    const notifier: Notifier = { desktop: async () => "skipped", slack: async () => undefined };
    await escalate({ action: "escalate", question: "Q", decisionId: "d1" }, event, undefined, { notifier, log: (m) => logs.push(m) }, { raw: {} });
    expect(logs.some((l) => /^notify desktop skipped \(not supported here\) id=/.test(l))).toBe(true);
  });

  it("logs when desktop is disabled in settings", async () => {
    const store = openStore(":memory:");
    store.saveSettings(settings({ desktop: false }));
    const logs: string[] = [];
    await escalate({ action: "escalate", question: "Q", decisionId: "d1" }, event, store, { notifier: recorder().notifier, log: (m) => logs.push(m) }, { raw: {} });
    expect(logs.some((l) => l.startsWith("notify desktop skipped (disabled in settings)"))).toBe(true);
  });
});
