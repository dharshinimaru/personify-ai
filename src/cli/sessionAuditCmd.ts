/** `personify audit` (the last session), `audit <n>`, `audit --list`, `audit --open`. */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { openStore } from "../daemon/store.js";
import { auditLines, listSessionLines, sessions, writeAudit } from "../ui/audit.js";
import { tildify } from "../ingest/privacy/paths.js";
import type { CliEnv } from "./env.js";

const USAGE = "usage: personify audit [<number>] [--open] | audit --list";
const openFile = (file: string): void => void execFileSync("open", [file], { stdio: "ignore", timeout: 10_000 });

export function sessionAuditCommand(args: string[], env: CliEnv, deps: { now?: Date; open?: (file: string) => void } = {}): { lines: string[]; code: number } {
  const now = deps.now ?? new Date();
  const list = args.includes("--list");
  const open = args.includes("--open");
  const rest = args.filter((a) => a !== "--list" && a !== "--open");
  const n = rest.length ? Number(rest[0]!.replace(/^#/, "")) : 1;
  if (rest.length > 1 || !Number.isInteger(n) || n < 1 || (list && (rest.length || open))) return { lines: [USAGE], code: 1 };
  if (!existsSync(env.dbPath)) return { lines: ["Nothing here yet. Run `personify init`."], code: 1 };
  const store = openStore(env.dbPath);
  try {
    const all = sessions(store);
    if (list) return { lines: listSessionLines(store, all, now), code: 0 };
    if (!all.length) return { lines: ["No sessions yet. They appear here after your next agent session."], code: 0 };
    const s = all[n - 1];
    if (!s) return { lines: [`There is no session ${n}. See them with: personify audit --list`], code: 1 };
    const lines = auditLines(store, s, { now, dir: env.personifyDir, latest: n === 1 });
    if (!open) return { lines, code: 0 };
    const file = writeAudit(store, env.personifyDir, s, now, n === 1);
    try {
      (deps.open ?? openFile)(file);
    } catch {
      return { lines: [`Couldn't open it. It's here: ${tildify(file, env.home)}`], code: 1 };
    }
    return { lines: [`Opened ${tildify(file, env.home)}`], code: 0 };
  } finally {
    store.close();
  }
}
