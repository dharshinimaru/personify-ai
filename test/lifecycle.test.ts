import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LAUNCHD_LABEL,
  MAX_LOG_BYTES,
  acquirePidfile,
  daemonStatus,
  generateLaunchdPlist,
  isAlive,
  logPath,
  openLog,
  pidPath,
  readPid,
  removePidfile,
  startDaemon,
  stopDaemon,
} from "../src/daemon/lifecycle.js";
import { run } from "../src/daemon/cli.js";
import { defaultDbPath } from "../src/daemon/store.js";

let home: string;
// A real tsx process start can take well over 5s when the machine is busy (full suite, parallel agents).
const SLOW_START = 25000;
const saved = { home: process.env.PERSONIFY_HOME, port: process.env.PERSONIFY_PORT };
const children: ChildProcess[] = [];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
    s.on("error", reject);
  });
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "personify-life-"));
  process.env.PERSONIFY_HOME = home;
  process.env.PERSONIFY_PORT = String(await freePort());
});

afterEach(async () => {
  await stopDaemon().catch(() => undefined);
  for (const c of children.splice(0)) c.kill("SIGKILL");
  if (saved.home === undefined) delete process.env.PERSONIFY_HOME;
  else process.env.PERSONIFY_HOME = saved.home;
  if (saved.port === undefined) delete process.env.PERSONIFY_PORT;
  else process.env.PERSONIFY_PORT = saved.port;
  rmSync(home, { recursive: true, force: true });
});

describe("paths", () => {
  it("honor PERSONIFY_HOME", () => {
    expect(pidPath()).toBe(join(home, "daemon.pid"));
    expect(logPath()).toBe(join(home, "daemon.log"));
    expect(defaultDbPath()).toBe(join(home, "personify.db"));
  });
});

describe("pidfile", () => {
  it("is created exclusively with mode 0600 and removed only by its owner", () => {
    acquirePidfile(process.pid);
    expect(readPid()).toBe(process.pid);
    expect(statSync(pidPath()).mode & 0o777).toBe(0o600);
    removePidfile(process.pid + 1); // someone else's pid: untouched
    expect(existsSync(pidPath())).toBe(true);
    removePidfile(process.pid);
    expect(existsSync(pidPath())).toBe(false);
  });

  it("replaces a stale pidfile", () => {
    writeFileSync(pidPath(), "999999");
    acquirePidfile(process.pid);
    expect(readPid()).toBe(process.pid);
  });

  it("ignores garbage contents", () => {
    writeFileSync(pidPath(), "not a pid");
    expect(readPid()).toBeUndefined();
    acquirePidfile(process.pid);
    expect(readPid()).toBe(process.pid);
  });
});

describe("log", () => {
  it("is created 0600 and rotated past the size cap", () => {
    const fd = openLog();
    expect(fd).toBeGreaterThan(0);
    expect(statSync(logPath()).mode & 0o777).toBe(0o600);
    writeFileSync(logPath(), Buffer.alloc(MAX_LOG_BYTES + 1));
    openLog();
    expect(existsSync(`${logPath()}.1`)).toBe(true);
    expect(statSync(logPath()).size).toBe(0);
  });
});

describe("status / stop edge cases", () => {
  it("reports stopped when there is no pidfile", async () => {
    const s = await daemonStatus();
    expect(s).toMatchObject({ running: false, stalePidfile: false });
    expect(await stopDaemon()).toEqual({ ok: true, message: "not running" });
  });

  it("clears a pidfile that points at a dead process", async () => {
    writeFileSync(pidPath(), "999999");
    expect((await daemonStatus()).stalePidfile).toBe(true);
    const r = await stopDaemon();
    expect(r.ok).toBe(true);
    expect(existsSync(pidPath())).toBe(false);
  });

  it("never signals an unrelated live process that reused the pid", async () => {
    const bystander = spawn("sleep", ["30"], { stdio: "ignore" });
    children.push(bystander);
    writeFileSync(pidPath(), String(bystander.pid));
    const r = await stopDaemon();
    expect(r.ok).toBe(true);
    expect(r.message).toContain("left it alone");
    expect(isAlive(bystander.pid!)).toBe(true);
    expect(existsSync(pidPath())).toBe(false);
  });

  it("refuses to start a second daemon over a live personify one", async () => {
    const r = await startDaemon({ timeoutMs: SLOW_START });
    expect(r.ok).toBe(true);
    const again = await startDaemon();
    expect(again.message).toContain("already running");
    expect(again.pid).toBe(r.pid);
  }, 20000);
});

describe("start / status / stop (real process)", () => {
  it("runs the full cycle and logs without payloads", async () => {
    const port = Number(process.env.PERSONIFY_PORT);
    const started = await startDaemon({ timeoutMs: SLOW_START });
    expect(started.ok).toBe(true);

    const st = await daemonStatus();
    expect(st.running).toBe(true);
    expect(st.pid).toBe(started.pid);
    expect(st.health).toMatchObject({ ok: true });

    // loopback-only bind
    const listing = execFileSync("lsof", ["-nP", "-a", "-p", String(st.pid), "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8" });
    expect(listing).toContain(`127.0.0.1:${port}`);
    expect(listing).not.toMatch(/\*:\d+|0\.0\.0\.0/);

    const lines: string[] = [];
    expect(await run(["status"], (s) => lines.push(s))).toBe(0);
    expect(lines[0]).toContain(`pid=${st.pid}`);

    const stopped = await stopDaemon();
    expect(stopped.ok).toBe(true);
    expect(isAlive(st.pid!)).toBe(false);
    expect(existsSync(pidPath())).toBe(false);
    expect((await daemonStatus()).running).toBe(false);

    const log = readFileSync(logPath(), "utf8");
    expect(log).toContain(`listening on 127.0.0.1:${port}`);
    expect(log).toContain("SIGTERM received");
    expect(await run(["status"], () => undefined)).toBe(3);
  }, 30000);

  it("a daemon whose port is taken fails fast, leaves no pidfile, and says why in the log", async () => {
    const port = Number(process.env.PERSONIFY_PORT);
    const blocker = createServer().listen(port, "127.0.0.1");
    await new Promise((r) => blocker.once("listening", r));
    try {
      const t0 = Date.now();
      const r = await startDaemon();
      expect(r.ok).toBe(false);
      expect(r.message).toContain("exited immediately");
      // Ceiling only: the message above proves the fast-exit path; full-suite load can slow the spawn.
      expect(Date.now() - t0).toBeLessThan(10000);
      expect(existsSync(pidPath())).toBe(false);
      expect(readFileSync(logPath(), "utf8")).toContain("server error");
    } finally {
      blocker.close();
    }
  }, 30000);
});

describe("cli", () => {
  it("rejects unknown commands", async () => {
    expect(await run(["bogus"], () => undefined)).toBe(64);
    expect(await run([], () => undefined)).toBe(64);
  });
});

describe("launchd plist", () => {
  it("generates a plist and installs nothing", () => {
    const xml = generateLaunchdPlist({ nodePath: "/usr/local/bin/node", serverPath: "/opt/p/dist/daemon/server.js", logFile: "/Users/u/.personify/daemon.log" });
    expect(xml).toContain(`<string>${LAUNCHD_LABEL}</string>`);
    expect(xml).toContain("<string>/usr/local/bin/node</string>");
    expect(xml).toContain("<string>/opt/p/dist/daemon/server.js</string>");
    expect(xml).toMatch(/RunAtLoad<\/key>\s*<true\/>/);
    expect(xml).toMatch(/KeepAlive<\/key>\s*<true\/>/);
    expect(xml).toMatch(/StandardOutPath<\/key>\s*<string>\/Users\/u\/\.personify\/daemon\.log/);
    expect(xml).not.toContain("EnvironmentVariables");
  });

  it("escapes XML and only sets env when asked", () => {
    const xml = generateLaunchdPlist({ nodePath: "/a&b/<node>", serverPath: "/s.js", logFile: "/l.log", home: "/h\"ome", port: 4000 });
    expect(xml).toContain("/a&amp;b/&lt;node&gt;");
    expect(xml).toContain("<key>PERSONIFY_HOME</key>");
    expect(xml).toContain("/h&quot;ome");
    expect(xml).toContain("<key>PERSONIFY_PORT</key>");
    expect(xml).toContain("<string>4000</string>");
  });

  it.runIf(process.platform === "darwin")("passes plutil -lint", () => {
    const f = join(home, "x.plist");
    writeFileSync(f, generateLaunchdPlist({ home: "/tmp/h", port: 1234 }));
    expect(execFileSync("plutil", ["-lint", f], { encoding: "utf8" })).toContain("OK");
  });

  it("the launchd-plist command prints to stdout and writes no file", async () => {
    const lines: string[] = [];
    expect(await run(["launchd-plist"], (s) => lines.push(s))).toBe(0);
    expect(lines.join("\n")).toContain("<plist");
    expect(existsSync(join(home, "dev.personify.daemon.plist"))).toBe(false);
  });
});
