/**
 * `personify replay [--limit N]`: see replay.ts and replayBehaviours.ts.
 * `personify replay --dry-run [--limit N] [--engine aic]`: evaluate without writing anything. Works
 * on a copy of the database. Scores your newest past permission prompts twice (model alone, then
 * blended with your per-action history) and your newest past turns for the done check, work you'd
 * reject and questions, and prints acts, precision, abstains, caught objections, Brier, ECE and
 * latency per type. `--engine aic` also scores with the AIC server on this machine, if one answers.
 */
import { existsSync } from "node:fs";
import { openSnapshotStore, openStore, type Store } from "../daemon/store.js";
import type { CliEnv } from "./env.js";
import { defaultEngine, DEFAULT_LIMIT, renderReplay, replayHistory, type ReplayResult } from "./replay.js";
import { engineFromDecisionEngine, OllamaScoringEngine, type ScoringEngine } from "../daemon/localScoring.js";
import { createLocalLlm, resolveLocalLlmConfig } from "../engine/localLlm.js";
import type { LlmClient } from "../engine/llm.js";
import { LocalEngine } from "../core/engine/local.js";
import { loadHistory } from "./history.js";
import { saveWorkHistory } from "./workHistory.js";
import { replayBehaviours, type BehaviourReplayResult } from "./replayBehaviours.js";
import { renderBins, renderMetrics } from "./replayMetrics.js";
import { compareEngines, type Timed, timed } from "./replayCompare.js";
import { USER_ID } from "./init.js";

export const AIC_URL = "http://127.0.0.1:8770";

/** Remembers each answer by input, so a second pass over the same prompts costs no model calls. */
export function memoEngine(inner: ScoringEngine): ScoringEngine {
  const cache = new Map<string, ReturnType<ScoringEngine["score"]>>();
  return {
    version: inner.version,
    score(input) {
      const k = JSON.stringify(input);
      let hit = cache.get(k);
      if (!hit) {
        cache.set(k, (hit = inner.score(input)));
        hit.catch(() => cache.delete(k)); // a failure is not an answer
      }
      return hit;
    },
  };
}

export interface ReplayDeps {
  engine?: ScoringEngine;
  llm?: LlmClient;
}

async function behaviours(env: CliEnv, store: Store, llm: LlmClient, scoring: ScoringEngine, limit: number): Promise<BehaviourReplayResult | undefined> {
  const history = await loadHistory(env, store.getSettings(USER_ID)?.includedRepos ?? []);
  if (history.length === 0) return undefined;
  return replayBehaviours({ history, store, llm, scoring, limit });
}

function behaviourLines(b: BehaviourReplayResult | undefined): string[] {
  if (!b) return ["  Past turns: no history to read (no repos included at init)."];
  const lines = [`  Past turns (newest 30%: ${b.turns} turns), done check / work you'd reject / questions:`, ...renderMetrics(b.metrics)];
  for (const [prefix, words] of [["done", "done check"], ["objection", "work you'd reject"], ["question", "questions"]] as const) {
    if (!b.metrics.some((m) => m.name.startsWith(prefix))) lines.push(`    ${words}: no checked case in these turns (acts 0, abstains 0).`);
  }
  if (b.failed) lines.push(`    ${b.failed} model call(s) failed and were skipped.`);
  return lines;
}

const latencyLine = (t: Timed): string => (t.calls ? `  Model latency: median ${Math.round(t.median())} ms, 95th percentile ${Math.round(t.p95())} ms over ${t.calls} call(s).` : "");

export async function replayCommand(args: string[], env: CliEnv, engine?: ScoringEngine, deps: ReplayDeps = {}): Promise<{ code: number; lines: string[] }> {
  const i = args.indexOf("--limit");
  const limit = i >= 0 ? Number(args[i + 1]) : DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) return { code: 1, lines: ["usage: personify replay [--dry-run] [--limit N] [--engine aic]"] };
  if (!existsSync(env.dbPath)) return { code: 1, lines: ["Nothing learned yet. Run `personify init` first."] };
  const dryRun = args.includes("--dry-run");
  const store = dryRun ? openSnapshotStore(env.dbPath) : openStore(env.dbPath);
  // With an injected engine and no model client (tests), only permission prompts are replayed.
  const llm = deps.llm ?? (engine ? undefined : createLocalLlm(resolveLocalLlmConfig({ dir: env.personifyDir })));
  try {
    if (dryRun) {
      const clock = timed(engine ?? defaultEngine(env));
      const memo = memoEngine(clock.engine);
      const run = (prior: boolean): Promise<ReplayResult> => replayHistory({ store, dir: env.personifyDir, engine: memo, limit, prior, dryRun: true });
      const alone = await run(false);
      const blended = alone.status === "ok" ? await run(true) : alone;
      const lines = ["personify replay --dry-run (nothing was written)", "", "  Model alone:", ...renderReplay(alone)];
      if (alone.status === "ok") {
        lines.push("", "  Model blended with your history for each action:", ...renderReplay(blended), "", "  Permission prompts by type (blended):", ...renderMetrics(blended.metrics), ...renderBins(blended.metrics));
        lines.push(latencyLine(clock));
      }
      if (llm) {
        const turnClock = timed(deps.engine ?? new OllamaScoringEngine(llm), llm);
        const b = await behaviours(env, store, turnClock.llm!, turnClock.engine, limit);
        lines.push("", ...behaviourLines(b), latencyLine(turnClock));
      }
      if (args.includes("--engine") && args[args.indexOf("--engine") + 1] === "aic" && alone.status === "ok") {
        const aic = engineFromDecisionEngine(new LocalEngine({ url: AIC_URL }));
        lines.push("", ...(await compareEngines({ store, dir: env.personifyDir, limit, base: memo, other: aic, otherName: "AIC server" })));
      }
      return { code: alone.status === "engine_failed" ? 1 : 0, lines };
    }

    const r = await replayHistory({ store, dir: env.personifyDir, engine: memoEngine(engine ?? defaultEngine(env)), limit });
    // Past turns that changed files, and what you did about them: the rework line and the work check start here.
    saveWorkHistory(store, await loadHistory(env, store.getSettings(USER_ID)?.includedRepos ?? []));
    const lines = ["personify replay", "", ...renderReplay(r)];
    if (llm && !store.listBehaviour().some((x) => x.source === "replay")) {
      const b = await behaviours(env, store, llm, new OllamaScoringEngine(llm), limit);
      if (b) for (const record of b.records) store.upsertBehaviour(record);
      lines.push("", ...behaviourLines(b));
    }
    if (r.replayed > 0) lines.push("  A running daemon loads this calibration the next time it starts.");
    return { code: r.status === "engine_failed" ? 1 : 0, lines };
  } finally {
    store.close();
  }
}
