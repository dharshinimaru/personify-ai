import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const built = resolve("dist/hook/shim.js");

// Runs the built shim through a symlink, as `npm link` does, and checks it reaches a daemon.
describe.skipIf(!existsSync(built))("built shim run through a symlink (npm link)", () => {
  let server: Server;
  let port: number;
  let dir: string;
  let link: string;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ exitCode: 2, stderr: "reached daemon" }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
    dir = mkdtempSync(join(tmpdir(), "personify-link-"));
    link = join(dir, "personify-hook");
    symlinkSync(built, link);
  });
  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reaches the daemon instead of silently doing nothing", async () => {
    const child = spawn(process.execPath, [link, "claude_code", "Stop"], {
      env: { ...process.env, PERSONIFY_PORT: String(port) },
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.end("{}");
    const code = await new Promise<number | null>((r) => child.on("close", r));
    expect(code).toBe(2);
    expect(stderr).toContain("reached daemon");
  });
});
