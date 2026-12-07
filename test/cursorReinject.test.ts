import { afterEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { handleEvent, startServer } from "../src/daemon/server.js";
import { openStore, type Store } from "../src/daemon/store.js";
import { buildReinjectContext } from "../src/daemon/contextKeeper.js";
import type { AgentEvent } from "../src/shared/schema.js";

// Re-injection after Cursor preCompact. The context keeper is wrapped (not replaced)
// so one test can make it return "" for a single call.
vi.mock("../src/daemon/contextKeeper.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/daemon/contextKeeper.js")>();
  return { ...actual, buildReinjectContext: vi.fn(actual.buildReinjectContext) };
});

const CWD = "/Users/someone/projects/demo-repo";
const SID_A = "conv-A";
const SID_B = "conv-B";
const SECRET_PROMPT =
  "SECRET-PROMPT-7f3a: refactor the billing module and drop the users table";

const tmpDirs: string[] = [];
const servers: Server[] = [];

function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), "personify-cursor-reinject-"));
  tmpDirs.push(d);
  return d;
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      if (!s.listening) return resolve();
      s.closeAllConnections();
      s.close(() => resolve());
    });
  }
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.mocked(buildReinjectContext).mockClear();
});

// Cursor payloads, shaped like the normalizer tests (conversation_id is the session id).
const base = (sid: string, extra: Record<string, unknown> = {}) => ({
  conversation_id: sid,
  cwd: CWD,
  workspace_roots: [CWD],
  ...extra,
});

const preCompact = (sid: string) => base(sid, { trigger: "auto", hook_event_name: "preCompact" });
const prompt = (sid: string, text = SECRET_PROMPT) =>
  base(sid, { prompt: text, hook_event_name: "beforeSubmitPrompt" });
const postTool = (sid: string) =>
  base(sid, {
    tool_name: "Read",
    tool_input: { file_path: "/Users/someone/projects/demo-repo/src/a.ts" },
    hook_event_name: "postToolUse",
  });

const cursorReq = (nativeEvent: string, payload: unknown) => ({
  agent: "cursor" as const,
  nativeEvent,
  payload,
});

/** Returns the additional_context from a stdout JSON body, or undefined when no stdout. */
function injectedContext(res: { stdout?: string }): string | undefined {
  if (res.stdout === undefined) return undefined;
  const body = JSON.parse(res.stdout) as { additional_context?: unknown };
  return typeof body.additional_context === "string" ? body.additional_context : undefined;
}

function startedStore(): Store {
  return openStore(":memory:");
}

async function startHttp(store: Store): Promise<{ base: string }> {
  const server = startServer({ port: 0, store });
  servers.push(server);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${port}` };
}

async function postEvent(baseUrl: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}/event`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

describe("cursor post-compaction re-injection (handleEvent)", () => {
  it("preCompact then postToolUse injects exactly once", async () => {
    const store = startedStore();
    expect(await handleEvent(cursorReq("preCompact", preCompact(SID_A)), store)).toEqual({ exitCode: 0 });

    const first = await handleEvent(cursorReq("postToolUse", postTool(SID_A)), store);
    expect(first.exitCode).toBe(0);
    expect(first.stdout).toBeDefined();
    const ctx = injectedContext(first);
    expect(typeof ctx).toBe("string");
    expect(ctx!.length).toBeGreaterThan(0);
    expect(Object.keys(JSON.parse(first.stdout!))).toEqual(["additional_context"]);

    const second = await handleEvent(cursorReq("postToolUse", postTool(SID_A)), store);
    expect(second.stdout).toBeUndefined();
    expect(second.exitCode).toBe(0);
    store.close();
  });

  it("is per session: compaction in A does not inject into B, and A still injects afterward", async () => {
    const store = startedStore();
    await handleEvent(cursorReq("preCompact", preCompact(SID_A)), store);

    const b = await handleEvent(cursorReq("postToolUse", postTool(SID_B)), store);
    expect(b.stdout).toBeUndefined();

    const a = await handleEvent(cursorReq("postToolUse", postTool(SID_A)), store);
    expect(injectedContext(a)?.length).toBeGreaterThan(0);
    store.close();
  });

  it("postToolUse with no prior preCompact does not inject", async () => {
    const store = startedStore();
    const res = await handleEvent(cursorReq("postToolUse", postTool(SID_A)), store);
    expect(res).toEqual({ exitCode: 0 });
    store.close();
  });

  it("two preCompacts followed by one postToolUse still injects only once", async () => {
    const store = startedStore();
    await handleEvent(cursorReq("preCompact", preCompact(SID_A)), store);
    await handleEvent(cursorReq("preCompact", preCompact(SID_A)), store);

    const first = await handleEvent(cursorReq("postToolUse", postTool(SID_A)), store);
    expect(injectedContext(first)?.length).toBeGreaterThan(0);

    const second = await handleEvent(cursorReq("postToolUse", postTool(SID_A)), store);
    expect(second.stdout).toBeUndefined();
    store.close();
  });

  it("non-postToolUse events between preCompact and postToolUse do not consume the flag", async () => {
    const store = startedStore();
    await handleEvent(cursorReq("preCompact", preCompact(SID_A)), store);

    const between: Array<[string, Record<string, unknown>]> = [
      ["preToolUse", base(SID_A, { tool_name: "Read", tool_input: { file_path: "/a" } })],
      ["beforeShellExecution", base(SID_A, { command: "npm test", sandbox: false })],
      ["afterShellExecution", base(SID_A, { command: "npm test", sandbox: false })],
      [
        "beforeMCPExecution",
        base(SID_A, { tool_name: "search", tool_input: { q: "x" }, mcp_server_name: "docs" }),
      ],
      [
        "afterMCPExecution",
        base(SID_A, {
          tool_name: "search",
          tool_input: { q: "x" },
          result_json: "{}",
          mcp_server_name: "docs",
        }),
      ],
    ];
    for (const [name, payload] of between) {
      const res = await handleEvent(cursorReq(name, payload), store);
      expect(res.stdout, `${name} must not inject`).toBeUndefined();
    }

    const post = await handleEvent(cursorReq("postToolUse", postTool(SID_A)), store);
    expect(injectedContext(post)?.length).toBeGreaterThan(0);
    store.close();
  });

  it("preCompact itself returns no stdout and exit 0, and the event is still stored", async () => {
    const store = startedStore();
    const res = await handleEvent(cursorReq("preCompact", preCompact(SID_A)), store);
    expect(res.stdout).toBeUndefined();
    expect(res.exitCode).toBe(0);

    const kinds = store.listEventsBySession(SID_A).map((e) => e.kind);
    expect(kinds).toContain("pre_compact");
    store.close();
  });

  it("events on the postToolUse path are still stored when injecting", async () => {
    const store = startedStore();
    await handleEvent(cursorReq("preCompact", preCompact(SID_A)), store);
    await handleEvent(cursorReq("postToolUse", postTool(SID_A)), store);

    const events = store.listEventsBySession(SID_A);
    expect(events.map((e) => e.kind)).toEqual(["pre_compact", "post_tool"]);
    expect(events.every((e) => e.agent === "cursor")).toBe(true);
    store.close();
  });

  it("no store passed: no crash, no inject", async () => {
    expect(await handleEvent(cursorReq("preCompact", preCompact(SID_A)))).toEqual({ exitCode: 0 });
    expect(await handleEvent(cursorReq("postToolUse", postTool(SID_A)))).toEqual({ exitCode: 0 });
  });

  it("store.consumeCompacted throws: returns exit 0 with no stdout, no crash", async () => {
    const store = startedStore();
    await handleEvent(cursorReq("preCompact", preCompact(SID_A)), store);
    const flaky: Store = {
      ...store,
      consumeCompacted: () => {
        throw new Error("disk on fire");
      },
    };
    let res: { exitCode: number; stdout?: string } | undefined;
    await expect(
      (async () => {
        res = await handleEvent(cursorReq("postToolUse", postTool(SID_A)), flaky);
      })(),
    ).resolves.toBeUndefined();
    expect(res).toEqual({ exitCode: 0 });
    store.close();
  });

  it("store.setCompacted throws on preCompact: returns exit 0, no crash", async () => {
    const store = startedStore();
    const flaky: Store = {
      ...store,
      setCompacted: () => {
        throw new Error("disk on fire");
      },
    };
    let res: { exitCode: number; stdout?: string } | undefined;
    await expect(
      (async () => {
        res = await handleEvent(cursorReq("preCompact", preCompact(SID_A)), flaky);
      })(),
    ).resolves.toBeUndefined();
    expect(res).toEqual({ exitCode: 0 });
    store.close();
  });

  it("inject with no stdout re-arms the flag so it fires on the next postToolUse", async () => {
    const store = startedStore();
    await handleEvent(cursorReq("preCompact", preCompact(SID_A)), store);

    // First call yields an empty context: formatter produces no stdout, so the flag must be restored.
    vi.mocked(buildReinjectContext).mockReturnValueOnce("");
    const empty = await handleEvent(cursorReq("postToolUse", postTool(SID_A)), store);
    expect(empty).toEqual({ exitCode: 0 });

    const retry = await handleEvent(cursorReq("postToolUse", postTool(SID_A)), store);
    expect(injectedContext(retry)?.length).toBeGreaterThan(0);

    const after = await handleEvent(cursorReq("postToolUse", postTool(SID_A)), store);
    expect(after.stdout).toBeUndefined();
    store.close();
  });

  it("Claude Code PreCompact then PostToolUse does not inject", async () => {
    const store = startedStore();
    const pre = await handleEvent(
      {
        agent: "claude_code",
        nativeEvent: "PreCompact",
        payload: { session_id: SID_A, cwd: CWD, hook_event_name: "PreCompact", trigger: "auto" },
      },
      store,
    );
    expect(pre.stdout).toBeUndefined();

    const post = await handleEvent(
      {
        agent: "claude_code",
        nativeEvent: "PostToolUse",
        payload: {
          session_id: SID_A,
          cwd: CWD,
          hook_event_name: "PostToolUse",
          tool_name: "Bash",
          tool_input: { command: "npm test" },
        },
      },
      store,
    );
    expect(post.stdout).toBeUndefined();
    expect(store.consumeCompacted(SID_A)).toBe(false);
    store.close();
  });
});

describe("cursor post-compaction re-injection (HTTP round trip)", () => {
  it("preCompact then postToolUse over POST /event injects once", async () => {
    const store = startedStore();
    const { base: url } = await startHttp(store);

    const pre = await postEvent(url, cursorReq("preCompact", preCompact(SID_A)));
    expect(pre.status).toBe(200);
    expect(pre.json).toEqual({ exitCode: 0 });

    const first = await postEvent(url, cursorReq("postToolUse", postTool(SID_A)));
    expect(first.status).toBe(200);
    expect(first.json.exitCode).toBe(0);
    const ctx = injectedContext(first.json);
    expect(ctx?.length).toBeGreaterThan(0);

    const second = await postEvent(url, cursorReq("postToolUse", postTool(SID_A)));
    expect(second.status).toBe(200);
    expect(second.json).toEqual({ exitCode: 0 });
  });
});

describe("store: setCompacted / consumeCompacted", () => {
  it("returns true once after set, then false", async () => {
    const store = startedStore();
    store.setCompacted("s1", true);
    expect(store.consumeCompacted("s1")).toBe(true);
    expect(store.consumeCompacted("s1")).toBe(false);
    store.close();
  });

  it("returns false for an unknown session", async () => {
    const store = startedStore();
    expect(store.consumeCompacted("never-seen")).toBe(false);
    store.close();
  });

  it("setting false clears a pending flag", async () => {
    const store = startedStore();
    store.setCompacted("s1", true);
    store.setCompacted("s1", false);
    expect(store.consumeCompacted("s1")).toBe(false);
    store.close();
  });

  it("setting true twice still yields a single consume", async () => {
    const store = startedStore();
    store.setCompacted("s1", true);
    store.setCompacted("s1", true);
    expect(store.consumeCompacted("s1")).toBe(true);
    expect(store.consumeCompacted("s1")).toBe(false);
    store.close();
  });

  it("flags are isolated per session", async () => {
    const store = startedStore();
    store.setCompacted("s1", true);
    expect(store.consumeCompacted("s2")).toBe(false);
    expect(store.consumeCompacted("s1")).toBe(true);
    store.close();
  });

  it("flag persists across close and reopen of a file database", async () => {
    const path = join(tmpDir(), "persist.db");
    const first = openStore(path);
    first.setCompacted("s-persist", true);
    first.close();

    const second = openStore(path);
    expect(second.consumeCompacted("s-persist")).toBe(true);
    expect(second.consumeCompacted("s-persist")).toBe(false);
    second.close();
  });
});

describe("store: migration v1 -> v2", () => {
  it("upgrades a v1 database, keeps existing events, and adds session_flags", async () => {
    const path = join(tmpDir(), "v1.db");

    const event: AgentEvent = {
      id: "evt-v1-1",
      agent: "cursor",
      kind: "post_tool",
      sessionId: "sess-v1",
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: CWD,
      repo: "demo-repo",
      tool: { name: "Read", input: { file_path: "/a.ts" } },
    };

    // Build a current DB, then roll it back to the v1 shape.
    const seed = openStore(path);
    seed.insertEvent(event);
    seed.close();

    const raw = new Database(path);
    raw.exec("DROP TABLE session_flags; DROP TABLE inbox;");
    raw.pragma("user_version = 1");
    expect(raw.pragma("user_version", { simple: true })).toBe(1);
    const tablesBefore = raw
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as { name: string }[];
    expect(tablesBefore.map((t) => t.name)).not.toContain("session_flags");
    raw.close();

    const upgraded = openStore(path);
    expect(upgraded.listEventsBySession("sess-v1")).toEqual([event]);
    upgraded.setCompacted("sess-v1", true);
    expect(upgraded.consumeCompacted("sess-v1")).toBe(true);
    upgraded.close();

    const check = new Database(path, { readonly: true });
    expect(check.pragma("user_version", { simple: true })).toBe(4);
    const tables = check
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as { name: string }[];
    expect(tables.map((t) => t.name)).toEqual(expect.arrayContaining(["session_flags", "inbox"]));
    check.close();
  });
});

describe("privacy: re-injection and flag storage", () => {
  it("neither the inject output nor session_flags contain prompt text", async () => {
    const path = join(tmpDir(), "privacy.db");
    const store = openStore(path);

    await handleEvent(cursorReq("beforeSubmitPrompt", prompt(SID_A)), store);
    await handleEvent(cursorReq("preCompact", preCompact(SID_A)), store);
    const res = await handleEvent(cursorReq("postToolUse", postTool(SID_A)), store);

    expect(res.stdout).toBeDefined();
    expect(res.stdout).not.toContain("SECRET-PROMPT");
    expect(res.stdout).not.toContain("billing");
    expect(res.stdout).not.toContain("users table");

    const ctx = injectedContext(res)!;
    expect(ctx).not.toContain("SECRET-PROMPT");
    expect(ctx).not.toContain("billing");

    store.close();

    const raw = new Database(path, { readonly: true });
    const flagRows = raw.prepare("SELECT * FROM session_flags").all();
    const eventRows = raw.prepare("SELECT data FROM events").all();
    raw.close();

    const flagDump = JSON.stringify(flagRows);
    expect(flagDump).not.toContain("SECRET-PROMPT");
    expect(flagDump).not.toContain("billing");
    expect(flagRows.length).toBe(1);

    // The prompt summary is stored as a length-only summary, never the raw text.
    const eventDump = JSON.stringify(eventRows);
    expect(eventDump).not.toContain("SECRET-PROMPT");
    expect(eventDump).toContain(`prompt (${SECRET_PROMPT.length} chars)`);
  });
});
