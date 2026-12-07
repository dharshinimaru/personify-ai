/**
 * `personify replay [--limit N]`: see replay.ts.
 * `personify replay --dry-run [--limit N]`: evaluate without writing anything. Scores your newest past
 * prompts twice, model alone and model blended with your per-action history, and prints both. The
 * model runs once per prompt (answers are cached; the model is deterministic), nothing is added to
 * the permission log, and calibration lives in memory only.
 */
import { existsSync } from "node:fs";
import { openStore } from "../daemon/store.js";
import type { CliEnv } from "./env.js";
import { defaultEngine, DEFAULT_LIMIT, renderReplay, replayHistory, type ReplayResult } from "./replay.js";
import type { ScoringEngine } from "../daemon/localScoring.js";

/** Remembers each answer by input, so a second pass over the same prompts costs no model calls. */
export function memoEngine(inner: ScoringEngine): ScoringEngine {
  const cache = new Map<string, ReturnType<ScoringEngine["score"]>>();
  return {
    version: inner.version,
    score(input) {
      const k = JSON.stringify(input);
      let hit = cache.get(k);
      if (!hit) cache.set(k, (hit = inner.score(input)));
      return hit;
    },
  };
}

export async function replayCommand(args: string[], env: CliEnv, engine?: ScoringEngine): Promise<{ code: number; lines: string[] }> {
  const i = args.indexOf("--limit");
  const limit = i >= 0 ? Number(args[i + 1]) : DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) return { code: 1, lines: ["usage: personify replay [--dry-run] [--limit N]"] };
  if (!existsSync(env.dbPath)) return { code: 1, lines: ["Nothing learned yet. Run `personify init` first."] };
  const store = openStore(env.dbPath);
  try {
    if (args.includes("--dry-run")) {
      const memo = memoEngine(engine ?? defaultEngine(env));
      const run = (prior: boolean): Promise<ReplayResult> => replayHistory({ store, dir: env.personifyDir, engine: memo, limit, prior, dryRun: true });
      const alone = await run(false);
      const blended = alone.status === "ok" ? await run(true) : alone;
      const lines = ["personify replay --dry-run (nothing was written)", "", "  Model alone:", ...renderReplay(alone)];
      if (alone.status === "ok") lines.push("", "  Model blended with your history for each action:", ...renderReplay(blended));
      return { code: alone.status === "engine_failed" ? 1 : 0, lines };
    }
    const r = await replayHistory({ store, dir: env.personifyDir, engine: engine ?? defaultEngine(env), limit });
    const lines = ["personify replay", "", ...renderReplay(r)];
    if (r.replayed > 0) lines.push("  A running daemon loads this calibration the next time it starts.");
    return { code: r.status === "engine_failed" ? 1 : 0, lines };
  } finally {
    store.close();
  }
}
