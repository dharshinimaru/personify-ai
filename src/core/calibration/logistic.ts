/**
 * Hierarchical logistic recalibration (predictor (g)).
 *
 *   logit(p) = a · logit(p_LLM) + b + u_reviewer,     u_reviewer ~ N(0, τ²)
 *
 * a and b are shared across reviewers (the pooled part: it fixes a systematic over/under-confidence of the
 * LLM). u_reviewer is a partially pooled per-reviewer intercept: with few outcomes it stays near 0, with many
 * it moves to the reviewer's own base rate. τ² is fit across reviewers, so the amount of shrinkage is learned
 * from the data rather than set by hand (the isotonic calibrator uses a fixed prior weight of ~20 instead).
 *
 * Fit: MAP by coordinate ascent (Newton steps for each u_g, a 2-D Newton step for (a, b)), with τ² updated by a
 * Laplace-approximate EM step. Weak priors a ~ N(1, 2²), b ~ N(0, 5²) keep tiny or one-class data from diverging.
 * A reviewer's intercept is then a 1-D MAP given only that reviewer's past outcomes (no look-ahead).
 */

export interface LogisticGroup {
  /** logit of the LLM's P(yes) for each past outcome */
  x: number[];
  /** outcome, 1 = yes */
  y: number[];
}

export interface PooledLogistic {
  a: number;
  b: number;
  /** variance of the per-reviewer intercepts */
  tau2: number;
  /** number of groups and observations the fit used */
  groups: number;
  n: number;
}

export interface LogisticOptions {
  iterations?: number;
  priorA?: { mean: number; variance: number };
  priorB?: { mean: number; variance: number };
  tau2Init?: number;
}

export const EPS = 0.01;
const TAU2_MIN = 1e-3;
const TAU2_MAX = 25;

export const sigmoid = (z: number): number => 1 / (1 + Math.exp(-z));

/** logit with p clipped to [eps, 1 − eps] so a model answering 0 or 1 doesn't produce ±∞. */
export function logit(p: number, eps = EPS): number {
  const q = Math.min(1 - eps, Math.max(eps, p));
  return Math.log(q / (1 - q));
}

function newtonIntercept(xs: number[], ys: number[], a: number, b: number, tau2: number, start = 0, steps = 6): { u: number; info: number } {
  let u = start;
  let info = 1 / tau2;
  for (let s = 0; s < steps; s++) {
    let grad = -u / tau2;
    let hess = 1 / tau2;
    for (let i = 0; i < xs.length; i++) {
      const p = sigmoid(a * xs[i]! + b + u);
      grad += ys[i]! - p;
      hess += p * (1 - p);
    }
    const step = Math.max(-2, Math.min(2, grad / hess));
    u += step;
    info = hess;
    if (Math.abs(step) < 1e-6) break;
  }
  return { u, info };
}

/** Curvature (negative Hessian) of the log posterior of one intercept at u: the inverse is its posterior variance. */
function curvature(xs: number[], a: number, b: number, u: number, tau2: number): number {
  let h = 1 / tau2;
  for (let i = 0; i < xs.length; i++) {
    const p = sigmoid(a * xs[i]! + b + u);
    h += p * (1 - p);
  }
  return h;
}

export function fitHierLogistic(groups: LogisticGroup[], opts: LogisticOptions = {}): PooledLogistic & { u: number[] } {
  const priorA = opts.priorA ?? { mean: 1, variance: 4 };
  const priorB = opts.priorB ?? { mean: 0, variance: 25 };
  const live = groups.filter((g) => g.x.length > 0);
  let a = priorA.mean;
  let b = priorB.mean;
  let tau2 = opts.tau2Init ?? 0.25;
  const u = new Array<number>(live.length).fill(0);
  const total = live.reduce((s, g) => s + g.x.length, 0);

  for (let outer = 0; outer < (opts.iterations ?? 25); outer++) {
    const before = [a, b, tau2];
    for (let sweep = 0; sweep < 3; sweep++) {
      // per-reviewer intercepts given (a, b)
      for (let g = 0; g < live.length; g++) u[g] = newtonIntercept(live[g]!.x, live[g]!.y, a, b, tau2, u[g]!, 2).u;
      // shared (a, b) given the intercepts
      let ga = -(a - priorA.mean) / priorA.variance;
      let gb = -(b - priorB.mean) / priorB.variance;
      let haa = 1 / priorA.variance;
      let hab = 0;
      let hbb = 1 / priorB.variance;
      for (let g = 0; g < live.length; g++) {
        const grp = live[g]!;
        for (let i = 0; i < grp.x.length; i++) {
          const x = grp.x[i]!;
          const p = sigmoid(a * x + b + u[g]!);
          const r = grp.y[i]! - p;
          const w = p * (1 - p);
          ga += r * x;
          gb += r;
          haa += w * x * x;
          hab += w * x;
          hbb += w;
        }
      }
      const det = haa * hbb - hab * hab;
      if (det > 1e-12) {
        const da = (hbb * ga - hab * gb) / det;
        const db = (haa * gb - hab * ga) / det;
        a += Math.max(-1, Math.min(1, da));
        b += Math.max(-1, Math.min(1, db));
      }
    }
    // τ²: Laplace-approximate EM, E[u²] ≈ û² + posterior variance
    if (live.length > 1) {
      let s = 0;
      for (let g = 0; g < live.length; g++) {
        s += u[g]! ** 2 + 1 / curvature(live[g]!.x, a, b, u[g]!, tau2);
      }
      tau2 = Math.min(TAU2_MAX, Math.max(TAU2_MIN, s / live.length));
    }
    if (Math.abs(a - before[0]!) + Math.abs(b - before[1]!) + Math.abs(tau2 - before[2]!) < 1e-4) break;
  }
  return { a, b, tau2, groups: live.length, n: total, u };
}

/** MAP intercept for one reviewer from their own past outcomes only (0 when there are none). */
export function reviewerIntercept(fit: PooledLogistic, xs: number[], ys: number[]): number {
  if (xs.length === 0) return 0;
  return newtonIntercept(xs, ys, fit.a, fit.b, fit.tau2).u;
}

export function predictLogistic(fit: PooledLogistic, u: number, pLlm: number): number {
  return sigmoid(fit.a * logit(pLlm) + fit.b + u);
}
