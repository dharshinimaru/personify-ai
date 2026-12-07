/**
 * Choosing the local model by calibration: latency timing, and a paired bootstrap on the Brier
 * difference between two engines over the same prompts. The default engine is kept unless another is
 * better with a 95% interval that excludes 0.
 */
import type { ScoringEngine } from "../daemon/localScoring.js";
import type { LlmClient } from "../engine/llm.js";
import type { Store } from "../daemon/store.js";
import { replayHistory } from "./replay.js";
import { renderMetrics } from "./replayMetrics.js";

export interface Timed {
  engine: ScoringEngine;
  llm?: LlmClient;
  readonly calls: number;
  median(): number;
  p95(): number;
}

export function timed(inner: ScoringEngine, llm?: LlmClient): Timed {
  const ms: number[] = [];
  const clock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const t = Date.now();
    const out = await fn();
    ms.push(Date.now() - t);
    return out;
  };
  const at = (q: number): number => {
    const s = [...ms].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? 0;
  };
  return {
    engine: { version: inner.version, score: (input) => clock(() => inner.score(input)) },
    ...(llm ? { llm: { ...(llm.name ? { name: llm.name } : {}), complete: (a) => clock(() => llm.complete(a)) } } : {}),
    get calls() {
      return ms.length;
    },
    median: () => at(0.5),
    p95: () => at(0.95),
  };
}

/** 95% percentile interval of mean(a[i] - b[i]) over paired resamples. Seeded: same input, same answer. */
export function bootstrapDiff(a: number[], b: number[], rounds = 2000, seed = 1): { mean: number; low: number; high: number } {
  const d = a.map((x, i) => x - b[i]!);
  const n = d.length;
  const mean = n ? d.reduce((s, x) => s + x, 0) / n : 0;
  let s = seed;
  const next = (): number => (s = (s * 48271) % 2147483647) / 2147483647;
  const means: number[] = [];
  for (let r = 0; r < rounds && n; r++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += d[Math.floor(next() * n)]!;
    means.push(sum / n);
  }
  means.sort((x, y) => x - y);
  return { mean, low: means[Math.floor(0.025 * means.length)] ?? 0, high: means[Math.floor(0.975 * means.length)] ?? 0 };
}

export async function compareEngines(o: { store: Store; dir: string; limit: number; base: ScoringEngine; other: ScoringEngine; otherName: string }): Promise<string[]> {
  const clock = timed(o.other);
  const run = (engine: ScoringEngine) => replayHistory({ store: o.store, dir: o.dir, engine, limit: o.limit, prior: false, dryRun: true });
  const base = await run(o.base);
  const other = await run(clock.engine);
  if (other.status !== "ok" || other.replayed !== base.replayed) {
    return [`  ${o.otherName}: not answering (or failed on some prompts). Skipped; the default engine stays.`];
  }
  const errors = (r: typeof base): number[] => r.errors;
  const diff = bootstrapDiff(errors(base), errors(other));
  const better = diff.low > 0;
  return [
    `  ${o.otherName}, model alone, by permission type:`,
    ...renderMetrics(other.metrics),
    `  Latency: median ${Math.round(clock.median())} ms over ${clock.calls} call(s).`,
    `  Brier(default) - Brier(${o.otherName}) = ${diff.mean.toFixed(4)}, 95% bootstrap [${diff.low.toFixed(4)}, ${diff.high.toFixed(4)}].`,
    better ? `  ${o.otherName} is better; consider switching.` : "  Not clearly better: the default engine stays.",
  ];
}
