/**
 * `personify watch`: for a spare terminal tab. One line per call as it happens: when, which agent, which
 * repo, what the agent was doing, and what Personify did or would have done.
 */
import { existsSync } from "node:fs";
import { openStore, type Store } from "../daemon/store.js";
import { AGENT_NAMES } from "../daemon/agents.js";
import { actOf, actWords, isCall } from "../ui/actions.js";
import { whatOf } from "../ui/log.js";
import { clip, WIDTH } from "../ui/style.js";
import type { V3Record } from "../v3/record.js";
import type { CliEnv } from "./env.js";

const pad = (x: number): string => String(x).padStart(2, "0");
const RECENT = 5;
const EVERY_MS = 700;

export function watchLine(r: V3Record): string {
  const d = new Date(r.ts);
  const did = actWords(actOf(r));
  const head = `${pad(d.getHours())}:${pad(d.getMinutes())}  ${AGENT_NAMES[r.agent ?? "claude_code"]} · ${clip(r.repo ?? "-", 14)}  `;
  return `${head}${clip(whatOf(r), Math.max(12, WIDTH - head.length - did.length - 4))}  → ${did}`;
}

/** The calls not shown yet, oldest first. `seen` is added to. */
export function newCalls(store: Pick<Store, "listV3">, since: string, seen: Set<string>): V3Record[] {
  const out = store.listV3({ since }).filter((r) => isCall(r) && !seen.has(r.id));
  for (const r of out) seen.add(r.id);
  return out;
}

export interface WatchOptions {
  /** Show the last few and return. */
  once?: boolean;
  print?: (line: string) => void;
  /** Resolves when it is time to stop (tests). */
  until?: Promise<void>;
  now?: Date;
}

export async function watchCommand(env: CliEnv, o: WatchOptions = {}): Promise<number> {
  const print = o.print ?? ((l: string) => console.log(l));
  if (!existsSync(env.dbPath)) {
    print("Nothing here yet. Run `personify init`.");
    return 1;
  }
  const store = openStore(env.dbPath);
  try {
    const now = o.now ?? new Date();
    const since = new Date(now.getTime() - 86_400_000).toISOString();
    const seen = new Set<string>();
    const recent = newCalls(store, since, seen).slice(-RECENT);
    for (const r of recent) print(watchLine(r));
    if (o.once) {
      if (!recent.length) print("No calls in the last day.");
      return 0;
    }
    print("Watching for calls. Ctrl-C to stop.");
    let stop = false;
    void o.until?.then(() => (stop = true));
    while (!stop) {
      await new Promise((res) => setTimeout(res, EVERY_MS));
      for (const r of newCalls(store, since, seen)) print(watchLine(r));
    }
    return 0;
  } finally {
    store.close();
  }
}
