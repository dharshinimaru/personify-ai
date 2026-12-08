/** `personify log`, `personify review`, `personify dev experiment` and `personify dev latency`. */
import { existsSync } from "node:fs";
import { openSnapshotStore, openStore } from "../daemon/store.js";
import { experimentLines, experimentResult, startExperiment, stopExperiment } from "../v3/experiment.js";
import { percentile } from "../v3/latency.js";
import { lastSession, logLines } from "../v3/log.js";
import { reviewSession } from "../v3/review.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";

type Out = { lines: string[]; code: number };

const NOTHING: Out = { lines: ["Nothing here yet. Run `personify init`."], code: 1 };

/** `--session last|<id>`; undefined when not given. null when the flag has no value. */
function sessionArg(args: string[]): string | undefined | null {
  const at = args.indexOf("--session");
  if (at < 0) return args.length ? null : undefined;
  const v = args[at + 1];
  return v && !v.startsWith("--") && args.length === 2 ? v : null;
}

export function logCommand(args: string[], env: CliEnv): Out {
  const want = sessionArg(args);
  if (want === null) return { lines: ["usage: personify log [--session last|<id>]"], code: 1 };
  if (!existsSync(env.dbPath)) return NOTHING;
  const store = openSnapshotStore(env.dbPath);
  try {
    const id = !want || want === "last" ? lastSession(store) : want;
    if (!id) return { lines: ["No calls recorded yet. They appear after your next agent session."], code: 0 };
    return { lines: logLines(store, id), code: 0 };
  } finally {
    store.close();
  }
}

export async function reviewCommand(args: string[], env: CliEnv, io: Prompter): Promise<number> {
  const want = sessionArg(args);
  if (want === null) {
    io.print("usage: personify review [--session last|<id>]");
    return 1;
  }
  if (!existsSync(env.dbPath)) {
    io.print(NOTHING.lines[0]);
    return 1;
  }
  const store = openStore(env.dbPath);
  try {
    await reviewSession(store, io, want);
    return 0;
  } finally {
    store.close();
  }
}

export function experimentCommand(args: string[], env: CliEnv): Out {
  const usage: Out = { lines: ["usage: personify dev experiment start [--by session|repo] | status | stop"], code: 1 };
  const [sub = "status", ...rest] = args;
  if (!["start", "status", "stop"].includes(sub)) return usage;
  let unit: "session" | "repo" = "session";
  if (rest.length) {
    if (sub !== "start" || rest[0] !== "--by" || (rest[1] !== "session" && rest[1] !== "repo") || rest.length !== 2) return usage;
    unit = rest[1];
  }
  if (!existsSync(env.dbPath)) return NOTHING;
  const store = openStore(env.dbPath);
  try {
    if (sub === "start") {
      startExperiment(store, unit);
      return {
        lines: [
          `Experiment started, alternating by ${unit}. Half of your ${unit === "repo" ? "repos" : "new sessions"} run with Personify on, half with it only watching.`,
          "Red lines still hold in both. Check it: personify dev experiment status. Stop it: personify dev experiment stop.",
        ],
        code: 0,
      };
    }
    if (sub === "stop") return { lines: stopExperiment(store) ? ["Experiment stopped. Personify is on for every new session.", "", ...experimentLines(experimentResult(store))] : ["No experiment was running."], code: 0 };
    return { lines: experimentLines(experimentResult(store)), code: 0 };
  } finally {
    store.close();
  }
}

/** p50/p95 of the consult itself, from the calls it logged. */
export function latencyCommand(env: CliEnv): Out {
  if (!existsSync(env.dbPath)) return NOTHING;
  const store = openSnapshotStore(env.dbPath);
  try {
    const by = new Map<string, number[]>();
    for (const r of store.listV3({ source: "live" })) {
      if (typeof r.ms !== "number") continue;
      const k = `${r.agent ?? "?"} ${r.event ?? "?"}${r.path === "model" ? " (with local model)" : ""}`;
      by.set(k, [...(by.get(k) ?? []), r.ms]);
    }
    if (!by.size) return { lines: ["No timed calls yet."], code: 0 };
    return { lines: ["Consult time per hook, ms (logged calls only)", ...[...by].sort().map(([k, v]) => `  ${k.padEnd(42)} n ${String(v.length).padStart(5)}  p50 ${percentile(v, 0.5)!.toFixed(1)}  p95 ${percentile(v, 0.95)!.toFixed(1)}`)], code: 0 };
  } finally {
    store.close();
  }
}
