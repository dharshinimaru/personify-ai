import { afterEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { startServer, handleEvent, MAX_BODY_BYTES } from "../src/daemon/server.js";
import { openStore, type Store } from "../src/daemon/store.js";
import type { AgentEvent } from "../src/shared/schema.js";

const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));

const servers: Server[] = [];

interface Started {
  server: Server;
  store: Store;
  base: string;
  port: number;
}

async function start(store: Store = openStore(":memory:")): Promise<Started> {
  const server = startServer({ port: 0, store });
  servers.push(server);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { server, store, base: `http://127.0.0.1:${port}`, port };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

async function postEvent(base: string, body: unknown): Promise<Response> {
  return fetch(`${base}/event`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function eventRequest(nativeEvent: string, payload: Record<string, unknown>) {
  return { agent: "claude_code", nativeEvent, payload };
}

const SID = "sess-test-1";
const CWD = "/Users/someone/projects/demo-repo";

const PAYLOADS: Record<string, Record<string, unknown>> = {
  SessionStart: {
    session_id: SID,
    transcript_path: "/Users/someone/.claude/projects/demo/session.jsonl",
    cwd: CWD,
    hook_event_name: "SessionStart",
    source: "startup",
  },
  UserPromptSubmit: {
    session_id: SID,
    transcript_path: "/Users/someone/.claude/projects/demo/session.jsonl",
    cwd: CWD,
    hook_event_name: "UserPromptSubmit",
    prompt: "refactor the auth module please",
  },
  PreToolUse: {
    session_id: SID,
    cwd: CWD,
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "npm test", description: "run tests", timeout: 120000 },
    tool_use_id: "toolu_01",
  },
  PostToolUse: {
    session_id: SID,
    cwd: CWD,
    hook_event_name: "PostToolUse",
    tool_name: "Read",
    tool_input: { file_path: "/Users/someone/projects/demo-repo/src/index.ts" },
    tool_response: { type: "text" },
    tool_use_id: "toolu_02",
  },
  PermissionRequest: {
    session_id: SID,
    cwd: CWD,
    hook_event_name: "PermissionRequest",
    tool_name: "Bash",
    tool_input: { command: "git status" },
  },
  PreCompact: {
    session_id: SID,
    cwd: CWD,
    hook_event_name: "PreCompact",
    trigger: "auto",
    custom_instructions: "",
  },
  Stop: {
    session_id: SID,
    cwd: CWD,
    hook_event_name: "Stop",
    stop_hook_active: false,
  },
  SessionEnd: {
    session_id: SID,
    cwd: CWD,
    hook_event_name: "SessionEnd",
    reason: "other",
  },
  Notification: {
    session_id: SID,
    cwd: CWD,
    hook_event_name: "Notification",
    message: "Claude needs your permission to use Bash",
  },
};

const EXPECTED_KIND: Record<string, string> = {
  SessionStart: "session_start",
  UserPromptSubmit: "prompt_submit",
  PreToolUse: "pre_tool",
  PostToolUse: "post_tool",
  PermissionRequest: "permission_request",
  PreCompact: "pre_compact",
  Stop: "stop",
  SessionEnd: "session_end",
  Notification: "notification",
};

afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeServer));
});

describe("GET /health", () => {
  it("returns ok, version and watch_only mode", async () => {
    const { base } = await start();
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, version: "0.0.1", mode: "watch_only" });
  });

  it("binds to 127.0.0.1 only", async () => {
    const { server } = await start();
    expect((server.address() as AddressInfo).address).toBe("127.0.0.1");
  });
});

describe("routing", () => {
  it("returns 404 for an unknown route", async () => {
    const { base } = await start();
    const res = await fetch(`${base}/nope`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not found" });
  });

  it("returns 404 for GET /event (POST only)", async () => {
    const { base } = await start();
    const res = await fetch(`${base}/event`);
    expect(res.status).toBe(404);
  });
});

describe("POST /event with real Claude Code payloads", () => {
  for (const [nativeEvent, payload] of Object.entries(PAYLOADS)) {
    it(`${nativeEvent} -> 200 {exitCode:0}, no stdout, event stored`, async () => {
      const { base, store } = await start();
      const res = await postEvent(base, eventRequest(nativeEvent, payload));
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toEqual({ exitCode: 0 });
      expect(body.stdout).toBeUndefined();

      const events = store.listEventsBySession(SID);
      expect(events.length).toBe(1);
      expect(events[0]!.kind).toBe(EXPECTED_KIND[nativeEvent]);
      expect(events[0]!.sessionId).toBe(SID);
      expect(events[0]!.agent).toBe("claude_code");
    });
  }
});

describe("privacy end to end", () => {
  it("never stores prompt text or edited file content", async () => {
    const { base, store } = await start();
    const SECRET_PROMPT = "SECRET_PROMPT_xq7741_do_not_store";
    const SECRET_CONTENT = "SECRET_CONTENT_zz9913_const_key";

    const prompt = await postEvent(
      base,
      eventRequest("UserPromptSubmit", { ...PAYLOADS.UserPromptSubmit, prompt: SECRET_PROMPT }),
    );
    expect(prompt.status).toBe(200);

    const edit = await postEvent(
      base,
      eventRequest("PostToolUse", {
        session_id: SID,
        cwd: CWD,
        hook_event_name: "PostToolUse",
        tool_name: "Edit",
        tool_input: {
          file_path: "/Users/someone/projects/demo-repo/src/config.ts",
          old_string: "const x = 1;",
          new_string: `const key = "${SECRET_CONTENT}";`,
        },
        tool_response: { success: true, content: SECRET_CONTENT },
      }),
    );
    expect(edit.status).toBe(200);

    const stored = JSON.stringify(store.listEventsBySession(SID));
    expect(stored).not.toContain(SECRET_PROMPT);
    expect(stored).not.toContain(SECRET_CONTENT);
    expect(stored).not.toContain("const x = 1;");
    expect(store.listEventsBySession(SID).length).toBe(2);
  });
});

describe("events that are not stored", () => {
  it("cursor agent -> 200 {exitCode:0} and nothing stored", async () => {
    const { base, store } = await start();
    const res = await postEvent(base, {
      agent: "cursor",
      nativeEvent: "preToolUse",
      payload: { session_id: SID, cwd: CWD },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ exitCode: 0 });
    expect(store.listEventsBySession(SID)).toEqual([]);
  });

  it("codex agent -> 200 {exitCode:0} and nothing stored", async () => {
    const { base, store } = await start();
    const res = await postEvent(base, {
      agent: "codex",
      nativeEvent: "PreToolUse",
      payload: { session_id: SID, cwd: CWD },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ exitCode: 0 });
    expect(store.listEventsBySession(SID)).toEqual([]);
  });

  it("unnormalizable claude payload (PreToolUse without tool_name) -> 200 and nothing stored", async () => {
    const { base, store } = await start();
    const res = await postEvent(
      base,
      eventRequest("PreToolUse", { session_id: SID, cwd: CWD, hook_event_name: "PreToolUse" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ exitCode: 0 });
    expect(store.listEventsBySession(SID)).toEqual([]);
  });

  it("unknown native event name -> 200 and nothing stored", async () => {
    const { base, store } = await start();
    const res = await postEvent(base, eventRequest("Bogus", { session_id: SID, cwd: CWD }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ exitCode: 0 });
    expect(store.listEventsBySession(SID)).toEqual([]);
  });
});

describe("request body handling", () => {
  it("returns 400 on invalid JSON", async () => {
    const { base } = await start();
    const res = await postEvent(base, "{not json");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad request" });
  });

  it("returns 413 for a body over 1 MiB and the server stays healthy", async () => {
    const { base } = await start();
    // fetch (undici) stalls when the server answers 413 before the upload finishes,
    // so use node:http, which reads the early response reliably.
    const big = JSON.stringify({ agent: "claude_code", nativeEvent: "Stop", payload: { pad: "x".repeat(MAX_BODY_BYTES + 1) } });
    const { status, text } = await new Promise<{ status?: number; text: string }>((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: Number(new URL(base).port),
          path: "/event",
          method: "POST",
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(big) },
        },
        (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => resolve({ status: res.statusCode, text: data }));
        },
      );
      req.on("error", reject);
      req.setTimeout(10000, () => req.destroy(new Error("413 request timed out")));
      req.end(big);
    });
    expect(status).toBe(413);
    expect(JSON.parse(text)).toEqual({ error: "too large" });

    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    expect(((await health.json()) as { ok: boolean }).ok).toBe(true);
  });

  it("accepts a body just under 1 MiB", async () => {
    const { base } = await start();
    const pad = "x".repeat(MAX_BODY_BYTES - 1024);
    const res = await postEvent(base, { agent: "claude_code", nativeEvent: "Stop", payload: { ...PAYLOADS.Stop, pad } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ exitCode: 0 });
  });
});

describe("Stop hook loop guard", () => {
  it("stop_hook_active true -> allowed, no output", async () => {
    const { base, store } = await start();
    const res = await postEvent(
      base,
      eventRequest("Stop", { ...PAYLOADS.Stop, stop_hook_active: true }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ exitCode: 0 });
    expect(body.stdout).toBeUndefined();
    expect(store.listEventsBySession(SID).length).toBe(1);
  });
});

describe("storage failure", () => {
  it("store that throws on insertEvent -> still 200 {exitCode:0}", async () => {
    const throwingStore = {
      insertEvent: () => {
        throw new Error("disk on fire");
      },
      listEventsBySession: () => [],
      close: vi.fn(),
    } as unknown as Store;
    const { base } = await start(throwingStore);
    const res = await postEvent(base, eventRequest("PreToolUse", PAYLOADS.PreToolUse));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ exitCode: 0 });
  });
});

describe("server lifecycle", () => {
  it("closing the server closes the store", async () => {
    const closeSpy = vi.fn();
    const stub = { insertEvent: vi.fn(), close: closeSpy } as unknown as Store;
    const { server } = await start(stub);
    await closeServer(server);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});

describe("handleEvent (unit)", async () => {
  it("returns {exitCode:0} for an allowed PreToolUse and stores the event", async () => {
    const store = openStore(":memory:");
    const res = await handleEvent(eventRequest("PreToolUse", PAYLOADS.PreToolUse) as never, store);
    expect(res).toEqual({ exitCode: 0 });
    expect(store.listEventsBySession(SID).length).toBe(1);
    store.close();
  });

  it("works without a store", async () => {
    expect(await handleEvent(eventRequest("Stop", PAYLOADS.Stop) as never)).toEqual({ exitCode: 0 });
  });

  it("never throws on garbage input", async () => {
    const garbage: unknown[] = [
      undefined,
      null,
      0,
      42,
      "string",
      [],
      {},
      { agent: "claude_code" },
      { agent: "claude_code", nativeEvent: 5, payload: {} },
      { agent: "claude_code", nativeEvent: "PreToolUse", payload: null },
      { agent: "claude_code", nativeEvent: "PreToolUse", payload: "not an object" },
      { agent: "claude_code", nativeEvent: "PreToolUse", payload: { session_id: 1 } },
      { agent: "claude_code", nativeEvent: "Stop", payload: { session_id: SID, stop_hook_active: true } },
      { agent: "cursor", nativeEvent: "preToolUse", payload: {} },
    ];
    for (const g of garbage) {
      await expect(handleEvent(g as never)).resolves.toBeDefined();
      expect(await handleEvent(g as never)).toEqual({ exitCode: 0 });
    }
  });

  it("never throws when the store throws", async () => {
    const badStore = {
      insertEvent: () => {
        throw new Error("boom");
      },
    } as unknown as Store;
    expect(await handleEvent(eventRequest("PreToolUse", PAYLOADS.PreToolUse) as never, badStore)).toEqual({ exitCode: 0 });
  });
});

describe("end-to-end shim", () => {
  it("shim exits 0 with empty stdout against a test daemon", async () => {
    const store = openStore(":memory:");
    const { port } = await start(store);
    const tsx = join(PROJECT_ROOT, "node_modules", ".bin", "tsx");
    const shim = join(PROJECT_ROOT, "src", "hook", "shim.ts");
    const payload = JSON.stringify(PAYLOADS.PreToolUse);

    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(tsx, [shim, "claude_code", "PreToolUse"], {
        env: { ...process.env, PERSONIFY_PORT: String(port) },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("shim timed out"));
      }, 20000);
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
      child.stdin.end(payload);
    });

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(store.listEventsBySession(SID).length).toBe(1);
  }, 30000);
});
