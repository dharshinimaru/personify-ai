/**
 * `personify pause --repo <path>`: stop personify for one repo. The daemon answers allow and logs
 * nothing for events from it. Drop a `.personify-off` file in the repo root to do the same by hand.
 */
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { OPT_OUT_FILE, pauseRepo } from "../daemon/optOut.js";
import { tildify } from "../ingest/privacy/paths.js";
import type { CliEnv } from "./env.js";

export function pauseCommand(args: string[], env: CliEnv, cwd: string = process.cwd()): { lines: string[]; code: number } {
  const i = args.indexOf("--repo");
  const target = i >= 0 ? args[i + 1] : undefined;
  if (!target || target.startsWith("-")) {
    return { lines: ["usage: personify pause --repo <path>", `  or create a ${OPT_OUT_FILE} file in the repo root`], code: 1 };
  }
  const path = resolve(cwd, target);
  if (!existsSync(path) || !statSync(path).isDirectory()) return { lines: [`  ${tildify(path, env.home)} is not a directory.`], code: 1 };
  const r = pauseRepo(env.personifyDir, path);
  return {
    lines: [
      r.added ? `  Paused ${tildify(r.path, env.home)}.` : `  ${tildify(r.path, env.home)} was already paused.`,
      "  The daemon answers allow and logs nothing for events from it (no restart needed).",
    ],
    code: 0,
  };
}
