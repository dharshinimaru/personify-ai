#!/usr/bin/env node
/**
 * personify-daemon start | stop | status | restart | launchd-plist
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { daemonStatus, generateLaunchdPlist, launchdPlistPath, startDaemon, stopDaemon } from "./lifecycle.js";

const USAGE = "usage: personify-daemon <start|stop|restart|status|launchd-plist>";

export async function run(argv: string[], out: (s: string) => void = console.log): Promise<number> {
  const cmd = argv[0];
  switch (cmd) {
    case "start": {
      const r = await startDaemon();
      out(`personify-daemon: ${r.message}`);
      return r.ok ? 0 : 1;
    }
    case "stop": {
      const r = await stopDaemon();
      out(`personify-daemon: ${r.message}`);
      return r.ok ? 0 : 1;
    }
    case "restart": {
      const s = await stopDaemon();
      if (!s.ok) {
        out(`personify-daemon: ${s.message}`);
        return 1;
      }
      const r = await startDaemon();
      out(`personify-daemon: ${r.message}`);
      return r.ok ? 0 : 1;
    }
    case "status": {
      const s = await daemonStatus();
      if (s.running) {
        out(`running  pid=${s.pid}  127.0.0.1:${s.port}  ${s.health ? `healthy (v${s.health.version}, ${s.health.mode})` : "not answering /health"}`);
        out(`log: ${s.log}`);
        return 0;
      }
      out(`stopped${s.stalePidfile ? " (stale pidfile)" : ""}  port=${s.port}`);
      return 3; // conventional "not running" status code
    }
    case "launchd-plist": {
      // Print only. Installing is deliberately left to the user.
      out(generateLaunchdPlist({ home: process.env.PERSONIFY_HOME, port: process.env.PERSONIFY_PORT ? Number(process.env.PERSONIFY_PORT) : undefined }).trimEnd());
      console.error(`\n# Not installed. To install: save as ${launchdPlistPath()} then run:\n#   launchctl bootstrap gui/$(id -u) ${launchdPlistPath()}`);
      return 0;
    }
    default:
      console.error(USAGE);
      return 64;
  }
}

// realpath: `npm link` runs us through a symlink (e.g. /usr/local/bin/personify-*).
function isEntryPoint(): boolean {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}
const isEntry = isEntryPoint();
if (isEntry) {
  run(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`personify-daemon: ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
