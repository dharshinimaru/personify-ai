/** In-memory latency samples per hook, split by whether the local model ran. For `personify dev latency` and the report. */
const samples = new Map<string, { fast: number[]; model: number[] }>();
const CAP = 5000;

export function recordLatency(agent: string, event: string, ms: number, usedModel: boolean): void {
  const k = `${agent}:${event}`;
  const s = samples.get(k) ?? { fast: [], model: [] };
  const arr = usedModel ? s.model : s.fast;
  arr.push(ms);
  if (arr.length > CAP) arr.shift();
  samples.set(k, s);
}

export const percentile = (xs: number[], q: number): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
};

export interface LatencyRow {
  hook: string;
  n: number;
  p50: number | null;
  p95: number | null;
  modelN: number;
  modelP95: number | null;
}

export function latencyReport(): LatencyRow[] {
  return [...samples.entries()].map(([hook, s]) => ({ hook, n: s.fast.length, p50: percentile(s.fast, 0.5), p95: percentile(s.fast, 0.95), modelN: s.model.length, modelP95: percentile(s.model, 0.95) }));
}

export const resetLatency = (): void => samples.clear();
