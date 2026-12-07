/**
 * Production calibrator: the pooled logistic map, i.e. benchmark predictor (g0).
 *
 *   calibrated = σ( a · logit(raw) + b )            raw clipped to [0.01, 0.99]
 *
 * (a, b) are fit per (domain, question_type) across ALL users with the hierarchical logistic model
 * (see logistic.ts), which accounts for between-user differences while fitting the shared map; at calibration
 * time the per-user intercept is NOT applied.
 *
 * Why no per-user layer: in the GitHub PR benchmark (213 reviewers, n up to 200 past outcomes) the partially
 * pooled per-reviewer intercept added nothing measurable over this pooled map ((g) − (g0): ΔBrier −0.0001 to
 * −0.0003, every CI spanning zero, no widening with n), while this pooled map beat the previous isotonic pooled
 * prior at every n and the raw LLM by ~0.01 Brier. Per-user ECE/Brier are still reported (report()).
 *
 * Learning loop: observe() records the outcome; the pooled map is refit every `autoRefitEvery` new outcomes in
 * that pool (and on refitPriors()), so the model still learns from every outcome, at pool level. Until a pool has
 * `minPooled` outcomes and `minUsers` users the map is the identity.
 *
 * Choice/score: only top-1 confidence is calibrated; the remaining mass is rescaled proportionally.
 * State is in memory; importPooled()/exportPooled() let a persistence layer carry the fitted map across cold starts.
 */
import type { Answer, CalibrationKey, CalibrationParams, Calibrator, RawScore } from "../../shared/decision.js";
import { rescaleTop, type CalibrationReport } from "./calibrator.js";
import { fitHierLogistic, logit, sigmoid, type LogisticGroup } from "./logistic.js";
import { brier, ece } from "./metrics.js";

export interface LogisticCalibratorOptions {
  /** Pooled outcomes needed before the map replaces the identity. */
  minPooled?: number;
  /** Distinct users needed as well (one user alone can't separate the shared map from their own intercept). */
  minUsers?: number;
  /** Refit a pool after this many new outcomes. 0 disables automatic refits (use refitPriors()). */
  autoRefitEvery?: number;
  now?: () => Date;
}

/** The fitted pooled map for one (domain, question_type). */
export interface PooledMap {
  a: number;
  b: number;
  /** variance of per-user intercepts found while fitting (diagnostic only; not used to calibrate) */
  tau2: number;
  groups: number;
  n: number;
}

interface Obs {
  raw: number;
  y: 0 | 1;
  /** Calibrated confidence the user would have been served before this outcome. */
  before: number;
}

interface Pool {
  groups: Map<string, LogisticGroup>;
  map: PooledMap | null;
  n: number;
  sinceFit: number;
}

const GRID = Array.from({ length: 21 }, (_, i) => i / 20);
const userKey = (k: CalibrationKey) => `${k.user}\u0000${k.domain}\u0000${k.question_type}`;
const poolKey = (domain: string, qt: string) => `${domain}\u0000${qt}`;
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

function top1(dist: Record<string, number>): { value: string; conf: number } {
  let value = "";
  let conf = -1;
  for (const [k, p] of Object.entries(dist)) {
    if (p > conf) {
      value = k;
      conf = p;
    }
  }
  return { value, conf: Math.max(0, conf) };
}

function truthToBool(truth: string | number | boolean): boolean {
  if (typeof truth === "boolean") return truth;
  if (typeof truth === "number") return truth > 0;
  return ["yes", "true", "1", "accepted", "approve", "approved"].includes(truth.trim().toLowerCase());
}

export class LogisticCalibrator implements Calibrator {
  private readonly minPooled: number;
  private readonly minUsers: number;
  private readonly autoRefitEvery: number;
  private readonly now: () => Date;
  private readonly pools = new Map<string, Pool>();
  private readonly users = new Map<string, { key: CalibrationKey; obs: Obs[] }>();
  private gen = 0;

  constructor(opts: LogisticCalibratorOptions = {}) {
    this.minPooled = opts.minPooled ?? 30;
    this.minUsers = opts.minUsers ?? 3;
    this.autoRefitEvery = opts.autoRefitEvery ?? 25;
    this.now = opts.now ?? (() => new Date());
  }

  // ── Calibrator interface ────────────────────────────────────────────

  async calibrate(key: CalibrationKey, raw: RawScore): Promise<{ answer: Answer; version: string }> {
    const version = `logistic-v1:g${this.gen}`;
    if (raw.type === "noul") return { answer: { value: this.mapP(key, raw.p) }, version };
    const { value, conf } = top1(raw.distribution);
    const c = this.mapP(key, conf);
    const distribution = rescaleTop(raw.distribution, value, c);
    if (raw.type === "choice") return { answer: { value, distribution, confidence: c }, version };
    return { answer: { value: Number(value), distribution, confidence: c }, version };
  }

  async observe(key: CalibrationKey, raw: RawScore, truth: string | number | boolean): Promise<void> {
    let p: number;
    let y: 0 | 1;
    if (raw.type === "noul") {
      p = clamp01(raw.p);
      y = truthToBool(truth) ? 1 : 0;
    } else {
      const t = top1(raw.distribution);
      p = clamp01(t.conf);
      y = String(truth) === t.value ? 1 : 0;
    }
    const before = this.mapP(key, p);
    const uk = userKey(key);
    const u = this.users.get(uk) ?? { key, obs: [] };
    u.obs.push({ raw: p, y, before });
    this.users.set(uk, u);

    const pool = this.pool(key.domain, key.question_type);
    const g = pool.groups.get(key.user) ?? { x: [], y: [] };
    g.x.push(logit(p));
    g.y.push(y);
    pool.groups.set(key.user, g);
    pool.n++;
    pool.sinceFit++;
    if (this.autoRefitEvery > 0 && pool.sinceFit >= this.autoRefitEvery) this.refit(pool);
  }

  async refitPriors(): Promise<void> {
    for (const pool of this.pools.values()) this.refit(pool);
  }

  // ── Reporting and persistence ───────────────────────────────────────

  /** Prequential per-user ECE/Brier: each outcome scored with the map that existed before it. */
  report(key: CalibrationKey): CalibrationReport {
    const obs = this.users.get(userKey(key))?.obs ?? [];
    const ys = obs.map((o) => o.y);
    return {
      n: obs.length,
      ece: ece(obs.map((o) => o.before), ys),
      brier: brier(obs.map((o) => o.before), ys),
      rawEce: ece(obs.map((o) => o.raw), ys),
      rawBrier: brier(obs.map((o) => o.raw), ys),
    };
  }

  /** The effective raw → calibrated map for this key (same for every user), sampled on a 0.05 grid. */
  params(key: CalibrationKey): CalibrationParams {
    const rep = this.report(key);
    return {
      ...key,
      version: `logistic-v1:g${this.gen}`,
      n_outcomes: rep.n,
      knots: GRID.map((raw) => ({ raw, calibrated: this.mapP(key, raw) })),
      ece: rep.ece,
      brier: rep.brier,
      updated_at: this.now().toISOString(),
    };
  }

  /** The fitted pooled map, or null while the pool is below its minimums. */
  exportPooled(domain: string, questionType: CalibrationKey["question_type"]): PooledMap | null {
    return this.pools.get(poolKey(domain, questionType))?.map ?? null;
  }

  /** Install a previously fitted map (e.g. loaded from the `calibration` table on a cold start). */
  importPooled(domain: string, questionType: CalibrationKey["question_type"], map: PooledMap): void {
    if (![map.a, map.b].every(Number.isFinite) || map.a < 0) throw new Error("invalid pooled map");
    this.pool(domain, questionType).map = { ...map };
    this.gen++;
  }

  keys(): CalibrationKey[] {
    return [...this.users.values()].map((u) => u.key);
  }

  // ── Internals ───────────────────────────────────────────────────────

  private pool(domain: string, qt: string): Pool {
    const k = poolKey(domain, qt);
    let p = this.pools.get(k);
    if (!p) {
      p = { groups: new Map(), map: null, n: 0, sinceFit: 0 };
      this.pools.set(k, p);
    }
    return p;
  }

  private refit(pool: Pool): void {
    pool.sinceFit = 0;
    if (pool.n < this.minPooled || pool.groups.size < this.minUsers) return;
    const fit = fitHierLogistic([...pool.groups.values()]);
    // a < 0 would invert the ordering of the model's confidence; a = 0 is the honest "uninformative" limit.
    pool.map = { a: Math.max(0, fit.a), b: fit.b, tau2: fit.tau2, groups: fit.groups, n: fit.n };
    this.gen++;
  }

  /** The pooled map applied to one probability (identity until the pool is fit). Used by the hierarchical calibrator. */
  pooledMap(key: CalibrationKey, p: number): number {
    return this.mapP(key, clamp01(p));
  }

  private mapP(key: CalibrationKey, p: number): number {
    const m = this.pools.get(poolKey(key.domain, key.question_type))?.map;
    return m ? clamp01(sigmoid(m.a * logit(p) + m.b)) : clamp01(p);
  }
}
