/** Probabilistic-forecast metrics shared by the calibrator and the benchmark. */

export const ECE_BINS = 10;

export function brier(ps: number[], ys: number[]): number | null {
  if (ps.length === 0) return null;
  let s = 0;
  for (let i = 0; i < ps.length; i++) s += (ps[i]! - ys[i]!) ** 2;
  return s / ps.length;
}

/** Expected calibration error with equal-width bins; empty input → null. */
export function ece(ps: number[], ys: number[], bins = ECE_BINS): number | null {
  const n = ps.length;
  if (n === 0) return null;
  const sumP = new Array<number>(bins).fill(0);
  const sumY = new Array<number>(bins).fill(0);
  const cnt = new Array<number>(bins).fill(0);
  for (let i = 0; i < n; i++) {
    const p = Math.min(1, Math.max(0, ps[i]!));
    const b = Math.min(bins - 1, Math.floor(p * bins));
    sumP[b]! += p;
    sumY[b]! += ys[i]!;
    cnt[b]!++;
  }
  let e = 0;
  for (let b = 0; b < bins; b++) {
    if (cnt[b]! > 0) e += (cnt[b]! / n) * Math.abs(sumP[b]! / cnt[b]! - sumY[b]! / cnt[b]!);
  }
  return e;
}

export interface Bin {
  /** Lower edge; the bin is [from, from + 1/bins). */
  from: number;
  n: number;
  meanP: number;
  /** Share that were actually yes. */
  yes: number;
}

/** The non-empty equal-width bins behind `ece` (a reliability table). */
export function reliabilityBins(ps: number[], ys: number[], bins = ECE_BINS): Bin[] {
  const acc = Array.from({ length: bins }, () => ({ n: 0, p: 0, y: 0 }));
  for (let i = 0; i < ps.length; i++) {
    const p = Math.min(1, Math.max(0, ps[i]!));
    const a = acc[Math.min(bins - 1, Math.floor(p * bins))]!;
    a.n++;
    a.p += p;
    a.y += ys[i]!;
  }
  return acc.flatMap((a, b) => (a.n ? [{ from: b / bins, n: a.n, meanP: a.p / a.n, yes: a.y / a.n }] : []));
}

/** Accuracy of thresholding P(yes) at 0.5. */
export function accuracy(ps: number[], ys: number[]): number | null {
  if (ps.length === 0) return null;
  let ok = 0;
  for (let i = 0; i < ps.length; i++) if ((ps[i]! >= 0.5 ? 1 : 0) === ys[i]) ok++;
  return ok / ps.length;
}
