import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { runShim } from "../src/hook/shim.js";

const FREE_PORT = 1; // nothing listens on port 1

describe("hook shim fails open", () => {
  it("exits 0 with no output when the daemon is down", async () => {
    const out = await runShim("claude_code", "PreToolUse", "{}", { port: FREE_PORT, timeoutMs: 200 });
    expect(out).toEqual({ exitCode: 0 });
  });

  it("exits 0 on unknown agent", async () => {
    expect(await runShim("vim", "PreToolUse", "{}")).toEqual({ exitCode: 0 });
  });

  it("exits 0 on malformed stdin", async () => {
    expect(await runShim("claude_code", "Stop", "{not json", { port: FREE_PORT })).toEqual({ exitCode: 0 });
  });

  describe("with a misbehaving daemon", () => {
    let server: Server;
    let port: number;
    let mode: "slow" | "bad" | "ok" = "ok";

    beforeAll(async () => {
      server = createServer((_req, res) => {
        if (mode === "slow") return setTimeout(() => res.end("{}"), 1000);
        res.writeHead(200, { "content-type": "application/json" });
        if (mode === "bad") return res.end(JSON.stringify({ exitCode: 7 }));
        res.end(JSON.stringify({ exitCode: 2, stderr: "off course: task is rate limiting, not auth" }));
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      port = (server.address() as AddressInfo).port;
    });
    afterAll(() => server.close());

    it("fails open on timeout", async () => {
      mode = "slow";
      const start = Date.now();
      expect(await runShim("claude_code", "PostToolUse", "{}", { port, timeoutMs: 100 })).toEqual({ exitCode: 0 });
      expect(Date.now() - start).toBeLessThan(800);
    });

    it("fails open on an invalid exit code", async () => {
      mode = "bad";
      expect(await runShim("claude_code", "PreToolUse", "{}", { port })).toEqual({ exitCode: 0 });
    });

    it("passes through a valid block", async () => {
      mode = "ok";
      const out = await runShim("claude_code", "PreToolUse", "{}", { port });
      expect(out.exitCode).toBe(2);
      expect(out.stderr).toContain("off course");
    });
  });
});
