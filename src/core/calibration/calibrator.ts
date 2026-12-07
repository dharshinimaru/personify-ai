/**
 * Hierarchical calibrator (Phase 1, Track A).
 *
 *   calibrated(p) = prior(p) + w · (userIso(prior(p)) − prior(p)),   w = n / (n + priorWeight)
 *
 * - prior: pooled isotonic map per (domain, question_type) fit on all users' (raw, outcome) pairs.
 *   Refit only by refitPriors() (weekly). Identity until the pool has `minPooled` observations.
 * - userIso: isotonic map fit on this user's outcomes *after* the prior is applied, so it is a
 *   correction on top of the prior. n = the user's outcome count; priorWeight ≈ 20.
 * - observe() updates the user's map synchronously (one call = visible to the next calibrate()).
 *
 * Choice / score: only top-1 confidence is calibrated; the remaining mass is rescaled
 * proportionally so the distribution still sums to 1.
 *
 * State is in memory; Track B owns persistence (CalibrationParams rows) and can rebuild
 * a calibrator by replaying outcomes through observe() + refitPriors().
 */
import type {
  Answer,
  CalibrationKey,
  CalibrationParams,
  Calibrator,
  RawScore,
} from "../../shared/decision.js";
import { applyKnots, fitIsotonic, type Knot } from "./isotonic.js";
import { LogisticCalibrator, type PooledMap } from "./logisticCalibrator.js";
import { brier, ece } from "./metrics.js";

export interface CalibratorOptions {
  /**
   * Which pooled map sits under the per-user correction. "logistic" (production) is the pooled logistic map
   * validated in the GitHub PR benchmark (it beat the isotonic prior at every n); "isotonic" is the original
   * pooled isotonic prior (default here so the benchmark's (d) predictor is unchanged).
   */
  prior?: "isotonic" | "logistic";
  /** Logistic prior only: refit the pooled map after this many new outcomes (and on refitPriors()). */
  pooledRefitEvery?: number;
  /**
   * Logistic prior only. "when-no-pool" (default, production): apply the per-user correction only while the pool
   * has no fitted map yet (few users, e.g. founder-only Phase 1); once a pooled map exists it is used as is,
   * because in the benchmark the per-user layer on top of it did not help (it cost ~0.001-0.002 Brier).
   * "always": the per-user correction is layered on the pooled map for everyone.
   */
  userCorrection?: "when-no-pool" | "always";
  /** Outcomes at which the user's correction gets weight 1/2. Spec: ~20. */
  priorWeight?: number;
  /** Pooled observations needed before a prior replaces the identity map. */
  minPooled?: number;
  now?: () => Date;
}

export interface CalibrationReport {
  n: number;
  /** Prequential: each outcome scored with the calibration that existed *before* it was observed. */
  ece: number | null;
  brier: number | null;
  rawEce: number | null;
  rawBrier: number | null;
}

interface Obs {
  raw: number;
  y: 0 | 1;
  /** Calibrated confidence the user would have been served before this outcome. */
  before: number;
}

interface UserSlot {
  obs: Obs[];
  knots: Knot[]; // fit on (prior(raw), y)
}

interface Pool {
  points: { x: number; y: number }[];
  knots: Knot[];
  n: number; // observations behind `knots`
}

const GRID = Array.from({ length: 21 }, (_, i) => i / 20);

const userKey = (k: CalibrationKey) => `${k.user}\u0000${k.domain}\u0000${k.question_type}`;
const groupKey = (k: CalibrationKey) => `${k.domain}\u0000${k.question_type}`;
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/** Top-1 of a distribution (first key wins ties, so results are deterministic). */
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

/** Move the top option to `newConf`, scaling the others proportionally (uniformly if they were all 0). */
export function rescaleTop(
  dist: Record<string, number>,
  value: string,
  newConf: number,
): Record<string, number> {
  const keys = Object.keys(dist);
  const total = keys.reduce((s, k) => s + (k === value ? 0 : dist[k]!), 0);
  const out: Record<string, number> = {};
  for (const k of keys) {
    if (k === value) out[k] = newConf;
    else if (total > 0) out[k] = (dist[k]! / total) * (1 - newConf);
    else out[k] = (1 - newConf) / Math.max(1, keys.length - 1);
  }
  return out;
}

function truthToBool(truth: string | number | boolean): boolean {
  if (typeof truth === "boolean") return truth;
  if (typeof truth === "number") return truth > 0;
  return ["yes", "true", "1", "accepted", "approve", "approved"].includes(truth.trim().toLowerCase());
}

export class HierarchicalCalibrator implements Calibrator {
  private readonly priorWeight: number;
  private readonly minPooled: number;
  private readonly now: () => Date;
  private readonly users = new Map<string, { key: CalibrationKey; slot: UserSlot }>();
  private readonly pools = new Map<string, Pool>();
  private priorGen = 0;
  private readonly logistic: LogisticCalibrator | null;
  private readonly pooledRefitEvery: number;
  private readonly userCorrection: "when-no-pool" | "always";
  private sinceRefit = 0;

  constructor(opts: CalibratorOptions = {}) {
    this.priorWeight = opts.priorWeight ?? 20;
    this.minPooled = opts.minPooled ?? 30;
    this.now = opts.now ?? (() => new Date());
    this.pooledRefitEvery = opts.pooledRefitEvery ?? 25;
    this.userCorrection = opts.userCorrection ?? "when-no-pool";
    // The logistic pool refits on this calibrator's schedule (so user corrections are refit with it), not its own.
    this.logistic = opts.prior === "logistic" ? new LogisticCalibrator({ autoRefitEvery: 0, minPooled: this.minPooled, now: this.now }) : null;
  }

  /** The fitted pooled logistic map for a pool, for persistence across cold starts (null for the isotonic prior). */
  exportPooled(domain: string, questionType: CalibrationKey["question_type"]): PooledMap | null {
    return this.logistic?.exportPooled(domain, questionType) ?? null;
  }

  /** Install a previously fitted pooled logistic map (logistic prior only). */
  importPooled(domain: string, questionType: CalibrationKey["question_type"], map: PooledMap): void {
    if (!this.logistic) throw new Error("importPooled requires prior: \"logistic\"");
    this.logistic.importPooled(domain, questionType, map);
    this.priorGen++;
    for (const { key, slot } of this.users.values()) this.fitUser(key, slot);
  }

  // ── Calibrator interface ────────────────────────────────────────────

  async calibrate(key: CalibrationKey, raw: RawScore): Promise<{ answer: Answer; version: string }> {
    const version = this.version(key);
    if (raw.type === "noul") {
      return { answer: { value: this.calibrateP(key, raw.p) }, version };
    }
    const { value, conf } = top1(raw.distribution);
    const c = this.calibrateP(key, conf);
    const distribution = rescaleTop(raw.distribution, value, c);
    if (raw.type === "choice") return { answer: { value, distribution, confidence: c }, version };
    return { answer: { value: Number(value), distribution, confidence: c }, version };
  }

  async observe(key: CalibrationKey, raw: RawScore, truth: string | number | boolean): Promise<void> {
    const { p, y } = this.toObservation(raw, truth);
    const before = this.calibrateP(key, p);
    const slot = this.slotFor(key);
    slot.obs.push({ raw: p, y, before });
    this.fitUser(key, slot);
    if (this.logistic) {
      await this.logistic.observe(key, raw, truth);
      // The pooled map learns from every outcome, refit in small batches so a refit is cheap.
      if (this.pooledRefitEvery > 0 && ++this.sinceRefit >= this.pooledRefitEvery) await this.refitPriors();
    } else {
      this.pool(key).points.push({ x: p, y });
    }
  }

  async refitPriors(): Promise<void> {
    this.sinceRefit = 0;
    if (this.logistic) await this.logistic.refitPriors();
    for (const pool of this.pools.values()) {
      pool.knots = pool.points.length >= this.minPooled ? fitIsotonic(pool.points) : [];
      pool.n = pool.points.length;
    }
    this.priorGen++;
    // User corrections are fit on prior-mapped inputs, so they must follow the new prior.
    for (const { key, slot } of this.users.values()) this.fitUser(key, slot);
  }

  // ── Reporting ───────────────────────────────────────────────────────

  report(key: CalibrationKey): CalibrationReport {
    const obs = this.users.get(userKey(key))?.slot.obs ?? [];
    const ys = obs.map((o) => o.y);
    return {
      n: obs.length,
      ece: ece(obs.map((o) => o.before), ys),
      brier: brier(obs.map((o) => o.before), ys),
      rawEce: ece(obs.map((o) => o.raw), ys),
      rawBrier: brier(obs.map((o) => o.raw), ys),
    };
  }

  /** The effective raw→calibrated map for this user, sampled on a 0.05 grid, in contract shape. */
  params(key: CalibrationKey): CalibrationParams {
    const rep = this.report(key);
    return {
      ...key,
      version: this.version(key),
      n_outcomes: rep.n,
      knots: GRID.map((raw) => ({ raw, calibrated: this.calibrateP(key, raw) })),
      ece: rep.ece,
      brier: rep.brier,
      updated_at: this.now().toISOString(),
    };
  }

  /** Users with at least one outcome, for per-user reporting. */
  keys(): CalibrationKey[] {
    return [...this.users.values()].map((u) => u.key);
  }

  // ── Internals ───────────────────────────────────────────────────────

  private version(key: CalibrationKey): string {
    return `${this.logistic ? "hier-v2" : "hier-v1"}:p${this.priorGen}:n${this.users.get(userKey(key))?.slot.obs.length ?? 0}`;
  }

  private toObservation(raw: RawScore, truth: string | number | boolean): { p: number; y: 0 | 1 } {
    if (raw.type === "noul") return { p: clamp01(raw.p), y: truthToBool(truth) ? 1 : 0 };
    const { value, conf } = top1(raw.distribution);
    return { p: clamp01(conf), y: String(truth) === value ? 1 : 0 };
  }

  private slotFor(key: CalibrationKey): UserSlot {
    const k = userKey(key);
    let u = this.users.get(k);
    if (!u) {
      u = { key, slot: { obs: [], knots: [] } };
      this.users.set(k, u);
    }
    return u.slot;
  }

  private pool(key: CalibrationKey): Pool {
    const g = groupKey(key);
    let p = this.pools.get(g);
    if (!p) {
      p = { points: [], knots: [], n: 0 };
      this.pools.set(g, p);
    }
    return p;
  }

  private priorOf(key: CalibrationKey, p: number): number {
    if (this.logistic) return this.logistic.pooledMap(key, p);
    const pool = this.pools.get(groupKey(key));
    return pool && pool.knots.length > 0 ? applyKnots(pool.knots, p) : p;
  }

  private fitUser(key: CalibrationKey, slot: UserSlot): void {
    slot.knots = fitIsotonic(slot.obs.map((o) => ({ x: this.priorOf(key, o.raw), y: o.y })));
  }

  private calibrateP(key: CalibrationKey, p: number): number {
    const prior = this.priorOf(key, clamp01(p));
    if (this.logistic && this.userCorrection === "when-no-pool" && this.logistic.exportPooled(key.domain, key.question_type)) return clamp01(prior);
    const slot = this.users.get(userKey(key))?.slot;
    const n = slot?.obs.length ?? 0;
    if (!slot || n === 0) return clamp01(prior);
    const user = applyKnots(slot.knots, prior);
    const w = n / (n + this.priorWeight);
    return clamp01(prior + w * (user - prior));
  }
}
