/** The numbers every replayed type reports. `y` is whether acting would have been right. */
import { brier, ece, reliabilityBins, type Bin } from "../core/calibration/metrics.js";

export interface Judged {
  /** Calibrated probability that acting is right; undefined = never scored (always left to the user). */
  p?: number;
  threshold: number;
  held?: boolean;
  y: boolean;
}

export interface TypeMetrics {
  name: string;
  labelled: number;
  acts: number;
  /** Share of acts that were right; null with no acts. */
  precision: number | null;
  abstains: number;
  /** Real objections: for done and objection, ones it would have caught; for permissions, ones it left to you. */
  caught: number;
  objections: number;
  brier: number | null;
  ece: number | null;
  /** Share the top choice was right, ignoring the threshold (questions). */
  top1?: number | null;
  bins: Bin[];
}

export type Kind = "permission" | "done" | "objection" | "question";

export function metricsFor(name: string, kind: Kind, items: Judged[]): TypeMetrics {
  const scored = items.filter((i): i is Judged & { p: number } => i.p !== undefined);
  const acts = scored.filter((i) => i.p >= i.threshold && !i.held);
  const right = acts.filter((i) => i.y).length;
  const ps = scored.map((i) => i.p);
  const ys = scored.map((i) => (i.y ? 1 : 0));
  // What the user objected to: the outcome itself for done/objection, a refusal for permissions.
  const objections = kind === "permission" ? items.filter((i) => !i.y).length : kind === "question" ? 0 : items.filter((i) => i.y).length;
  const caught = kind === "permission" ? objections - acts.filter((i) => !i.y).length : kind === "question" ? 0 : right;
  return {
    name,
    labelled: items.length,
    acts: acts.length,
    precision: acts.length ? right / acts.length : null,
    abstains: items.length - acts.length,
    caught,
    objections,
    brier: brier(ps, ys),
    ece: ece(ps, ys),
    bins: reliabilityBins(ps, ys),
    // For a question, y is "the top choice was theirs".
    ...(kind === "question" ? { top1: scored.length ? ys.reduce<number>((a, b) => a + b, 0) / scored.length : null } : {}),
  };
}

const pct = (x: number | null | undefined): string => (x === null || x === undefined ? "n/a" : `${Math.round(x * 100)}%`);
const num = (x: number | null): string => (x === null ? "n/a" : x.toFixed(3));

export function renderMetrics(metrics: TypeMetrics[]): string[] {
  if (metrics.length === 0) return ["    nothing labelled to measure"];
  const lines = [`    ${"type".padEnd(34)} ${"n".padStart(4)} ${"acts".padStart(5)} ${"prec".padStart(5)} ${"abstain".padStart(7)} ${"caught".padStart(8)} ${"Brier".padStart(6)} ${"ECE".padStart(6)}  top-1`];
  for (const m of metrics) {
    const caught = m.name.startsWith("question") ? "-" : `${m.caught}/${m.objections}`;
    lines.push(
      `    ${m.name.padEnd(34)} ${String(m.labelled).padStart(4)} ${String(m.acts).padStart(5)} ${pct(m.precision).padStart(5)} ${String(m.abstains).padStart(7)} ${caught.padStart(8)} ${num(m.brier).padStart(6)} ${num(m.ece).padStart(6)}  ${m.top1 === undefined ? "-" : pct(m.top1)}`,
    );
  }
  return lines;
}

/** Reliability table: for each confidence range, how often it was actually right. */
export function renderBins(metrics: TypeMetrics[]): string[] {
  return metrics.flatMap((m) => [
    `    ${m.name}: said / was yes`,
    ...m.bins.map((b) => `      ${b.from.toFixed(1)}-${(b.from + 0.1).toFixed(1)}  n ${String(b.n).padStart(4)}   said ${b.meanP.toFixed(3)}   was ${b.yes.toFixed(3)}`),
  ]);
}
