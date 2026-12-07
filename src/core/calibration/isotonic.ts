/** Isotonic regression (pool-adjacent-violators) with linear interpolation at apply time. */

export interface Knot {
  raw: number;
  calibrated: number;
}

export interface Point {
  x: number;
  y: number;
  w?: number;
}

/** Fit a non-decreasing map x → y. Returns knots sorted by raw; [] when there are no points. */
export function fitIsotonic(points: Point[]): Knot[] {
  if (points.length === 0) return [];
  const sorted = [...points].sort((a, b) => a.x - b.x);
  // Blocks hold weighted means; equal-x points start merged.
  const blocks: { xw: number; yw: number; w: number }[] = [];
  for (const p of sorted) {
    const w = p.w ?? 1;
    const last = blocks[blocks.length - 1];
    if (last && last.xw / last.w === p.x) {
      last.xw += p.x * w;
      last.yw += p.y * w;
      last.w += w;
    } else {
      blocks.push({ xw: p.x * w, yw: p.y * w, w });
    }
    while (blocks.length > 1) {
      const b = blocks[blocks.length - 1]!;
      const a = blocks[blocks.length - 2]!;
      if (a.yw / a.w <= b.yw / b.w) break;
      a.xw += b.xw;
      a.yw += b.yw;
      a.w += b.w;
      blocks.pop();
    }
  }
  return blocks.map((b) => ({ raw: b.xw / b.w, calibrated: b.yw / b.w }));
}

/** Piecewise-linear evaluation, clamped to the end knots. Identity when there are no knots. */
export function applyKnots(knots: Knot[], x: number): number {
  if (knots.length === 0) return x;
  const first = knots[0]!;
  const last = knots[knots.length - 1]!;
  if (x <= first.raw) return first.calibrated;
  if (x >= last.raw) return last.calibrated;
  let lo = 0;
  let hi = knots.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (knots[mid]!.raw <= x) lo = mid;
    else hi = mid;
  }
  const a = knots[lo]!;
  const b = knots[hi]!;
  const span = b.raw - a.raw;
  if (span <= 0) return b.calibrated;
  return a.calibrated + ((x - a.raw) / span) * (b.calibrated - a.calibrated);
}
