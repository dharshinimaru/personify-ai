import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awayCommand, reportCommand } from "../../src/cli/away.js";
import { clearInbox, inboxLines } from "../../src/cli/inbox.js";
import { awayReason, noteUser, setAwayMode } from "../../src/daemon/away.js";
import type { Dogfood } from "../../src/daemon/dogfood.js";
import type { Notifier } from "../../src/daemon/escalate.js";
import { handleEvent, type HandleDeps } from "../../src/daemon/server.js";
import { openStore, type Store } from "../../src/daemon/store.js";
import { configureEngine, flushShadow, handle } from "../../src/engine/index.js";
import type { RedLine } from "../../src/shared/schema.js";
import { tempHome } from "../cli/helpers.js";
import { chooser, objector, stop } from "./helpers.js";

const LONG_AGO = () => new Date(Date.now() - 3_600_000).toISOString();
const push = { tool_name: "Bash", tool_input: { command: "git push --force origin main" } };
const build = { tool_name: "Bash", tool_input: { command: "npm run build" } };
const ask = { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Where should the helper go?", options: [{ label: "src/util" }, { label: "src/lib" }] }] } };
const noForcePush: RedLine[] = [{ kind: "action", action: "force_push" }];

beforeEach(() => void vi.stubEnv("PERSONIFY_USER_NAME", "Sam"));
afterEach(() => {
  vi.unstubAllEnvs();
  configureEngine(undefined);
});

function setup(store: Store = openStore(":memory:")) {
  store.saveSettings({ userId: "local", confidenceThreshold: 0.9, preferAskOverGuess: true, redLines: noForcePush, escalation: { desktop: true }, shareAnonymousDecisions: false, includedRepos: [] });
  configureEngine({ store, llm: objector(0.01), scoring: chooser(0), name: "Sam", deadlineMs: 200 });
  const notes: string[] = [];
  const notifier: Notifier = { desktop: async (title, message) => void notes.push(`${title}: ${message}`), slack: async () => undefined };
  const observed: string[] = [];
  const dogfood = { observe: (_e: unknown, _p: unknown, native: string) => void observed.push(native), answerPermission: async () => false, onPermissionRecord: () => undefined, logDir: null } as unknown as Dogfood;
  const deps: HandleDeps = { engine: handle, optOutDir: "/nonexistent", notifier, dogfood };
  const send = async (nativeEvent: string, payload: Record<string, unknown> = {}) => {
    const out = await handleEvent({ agent: "claude_code", nativeEvent, payload: { session_id: "s1", cwd: "/work/app", permission_mode: "default", ...payload } }, store, deps);
    await flushShadow();
    return out.stdout ? (JSON.parse(out.stdout) as Record<string, any>) : null;
  };
  const leave = () => store.setKv("last_user_ts", LONG_AGO());
  const held = () => store.listInbox({ status: "open" }).filter((r) => r.kind === "held");
  return { store, send, leave, held, notes, observed };
}

describe("away mode", () => {
  it("denies what would wait for you, with the reason, and queues it", async () => {
    const r = setup();
    setAwayMode(r.store, true);
    r.leave();
    const permission = await r.send("PermissionRequest", build);
    expect(permission!.hookSpecificOutput.decision).toEqual({ behavior: "deny", message: awayReason("Sam") });
    const redLine = await r.send("PreToolUse", push);
    expect(redLine!.hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: awayReason("Sam") });
    const question = await r.send("PreToolUse", ask);
    expect(question!.hookSpecificOutput.permissionDecision).toBe("deny");
    const asking = await r.send("Stop", stop("Should I also rename the module?"));
    expect(asking).toEqual({ decision: "block", reason: awayReason("Sam") });
    expect(r.held().map((h) => h.what ?? h.question)).toHaveLength(4);
    expect(r.held().some((h) => h.what?.includes("git push --force"))).toBe(true);
    // Never observed as a permission prompt, so it can't be learned as your "no".
    expect(r.observed).not.toContain("PermissionRequest");
    expect(r.store.listBehaviour().filter((b) => b.behaviour === "question").every((b) => b.outcome === "noise")).toBe(true);
    expect(r.store.listInbox({ status: "open" }).filter((i) => i.kind === "question")).toHaveLength(0);
  });

  it("holds a credential prompt instead of asking", async () => {
    const r = setup();
    setAwayMode(r.store, true);
    r.leave();
    const secret = ["", "ss" + "h", "config"].join("/").slice(1);
    const out = await r.send("PreToolUse", { tool_name: "Read", tool_input: { file_path: `/home/x/.${secret}` } });
    expect(out!.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(r.held()).toHaveLength(1);
  });

  it("does not block a stop that is already continuing, or ordinary work", async () => {
    const r = setup();
    setAwayMode(r.store, true);
    r.leave();
    expect(await r.send("Stop", stop("Should I go on?", { stop_hook_active: true }))).toBeNull();
    expect(await r.send("PreToolUse", build)).toBeNull();
    expect(r.held()).toHaveLength(0);
  });

  it("changes nothing when off, or when you are here", async () => {
    for (const [on, away] of [[false, true], [true, false]] as const) {
      const r = setup();
      setAwayMode(r.store, on);
      if (away) r.leave();
      else await r.send("UserPromptSubmit", { prompt: "add the page" });
      expect(await r.send("PermissionRequest", build)).toBeNull();
      // A red line is held for you to answer (v3), not denied or queued: away mode itself changes nothing.
      expect((await r.send("PreToolUse", push))!.hookSpecificOutput.permissionDecision).toBe("ask");
      expect(await r.send("PreToolUse", ask)).toBeNull();
      expect(await r.send("Stop", stop("Should I also rename the module?"))).toBeNull();
      expect(r.held()).toHaveLength(0);
      expect(r.observed).toContain("PermissionRequest");
    }
  });

  it("notifies once when the agent finishes, and shows the summary when you're back", async () => {
    const r = setup();
    setAwayMode(r.store, true);
    r.leave();
    await r.send("PermissionRequest", build);
    await r.send("Stop", stop("Finished what I could."));
    await r.send("Notification", { message: "waiting" });
    expect(r.notes.filter((n) => n.includes("while you were away"))).toHaveLength(1);
    const back = await r.send("UserPromptSubmit", { prompt: "I'm back" });
    expect(back!.systemMessage).toContain("while you were away");
    expect(back!.systemMessage).toMatch(/Needs you \(1\)/);
    expect(await r.send("UserPromptSubmit", { prompt: "carry on" })).toBeNull();
  });

  it("an answered question counts as you being here", async () => {
    const r = setup();
    r.leave();
    await r.send("PostToolUse", { ...ask, tool_response: {} });
    setAwayMode(r.store, true);
    expect(await r.send("PermissionRequest", build)).toBeNull();
  });
});

describe("personify away, report, inbox", () => {
  it("switches, reports and shows the queue first", async () => {
    const t = tempHome();
    try {
      expect(awayCommand(["on"], t.env).code).toBe(1); // not set up
      const r = setup(openStore(t.env.dbPath));
      expect(awayCommand(["on", "--minutes", "5"], t.env).lines[0]).toContain("on. After 5 minutes");
      r.leave();
      await r.send("PermissionRequest", build);
      noteUser(r.store, new Date().toISOString());
      const report = reportCommand([], t.env).lines.join("\n");
      expect(report).toContain("your last time away");
      expect(report).toMatch(/Needs you \(1\)[\s\S]*Held: Bash: npm run build/);
      const inbox = inboxLines(t.env);
      expect(inbox[2]).toContain("Held while you were away");
      expect(clearInbox(t.env)).toEqual(["Cleared 1 item."]);
      expect(inboxLines(t.env).join("\n")).not.toContain("Held while you were away");
      expect(awayCommand(["off"], t.env).lines[0]).toContain("is off");
      r.store.close();
    } finally {
      t.cleanup();
    }
  });
});
