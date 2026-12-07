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

/** Accuracy of thresholding P(yes) at 0.5. */
export function accuracy(ps: number[], ys: number[]): number | null {
  if (ps.length === 0) return null;
  let ok = 0;
  for (let i = 0; i < ps.length; i++) if ((ps[i]! >= 0.5 ? 1 : 0) === ys[i]) ok++;
  return ok / ps.length;
}
