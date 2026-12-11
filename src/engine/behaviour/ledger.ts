/**
 * The behaviour log: guesses, calibration, readiness and modes for done / question / objection.
 *
 * Readiness reuses the permission gates (promotionStatus) unchanged, and adds one: the calibration
 * error of the served probabilities over the labelled window must be under MAX_ECE.
 * Every probability served comes out of the HierarchicalCalibrator, fit on this key's earlier labels.
 */
import type { BehaviourKind, BehaviourOutcome, BehaviourRecord, DecisionType } from "../../shared/schema.js";
import type { CalibrationKey } from "../../shared/decision.js";
import { brier, ece, HierarchicalCalibrator } from "../../core/calibration/index.js";
import { MAX_ECE, promotionStatus, PROMOTION, type PermissionRecord, type TypeStatus } from "../../daemon/autoAnswer.js";
import { gatesFor, trustLevel } from "../../daemon/trust.js";
import type { Store } from "../../daemon/store.js";
import { behaviourKey, parseBehaviourKey } from "./keys.js";
import { markPaused } from "../../ui/paused.js";
import { uiOfCategory } from "../../ui/words.js";

export { MAX_ECE };
/** Labels the calibrator learns from (newest). */
const CALIBRATION_WINDOW = 300;
const DEFAULT_THRESHOLD = 0.9;

export const isLabelled = (r: BehaviourRecord): boolean => r.outcome === "accepted" || r.outcome === "rejected" || r.outcome === "undone";

export function thresholdFor(store: Store): number {
  const t = store.getSettings()?.confidenceThreshold;
  return typeof t === "number" && t > 0.5 && t < 1 ? t : DEFAULT_THRESHOLD;
}

const calKey = (name: string): CalibrationKey => ({ user: "local", domain: `coding:${name}`, question_type: "noul" });
const clampP = (p: number): number => Math.min(0.99, Math.max(0.01, p));

/** Labels the calibrator may learn from: not ones shaped by Personify's own action (undone ones are real). */
const teaches = (r: BehaviourRecord): boolean => isLabelled(r) && r.raw !== undefined && (!r.auto || r.outcome === "undone");

/** A calibrator for one behaviour, fit on the given labelled records in time order. */
export async function calibratorFrom(name: string, records: BehaviourRecord[]): Promise<HierarchicalCalibrator> {
  const c = new HierarchicalCalibrator();
  for (const r of records.filter(teaches).slice(-CALIBRATION_WINDOW)) await c.observe(calKey(name), { type: "noul", p: r.raw! }, r.outcome === "accepted");
  return c;
}

export async function applyCalibrator(c: HierarchicalCalibrator, name: string, raw: number): Promise<number> {
  const { answer } = await c.calibrate(calKey(name), { type: "noul", p: clampP(raw) });
  return (answer as { value: number }).value;
}

/** raw model/prior score -> the probability Personify serves. */
export async function calibrate(store: Store, behaviour: BehaviourKind, category: DecisionType, raw: number): Promise<number> {
  const name = behaviourKey(behaviour, category);
  const records = store.listBehaviour({ behaviour, category });
  return applyCalibrator(await calibratorFrom(name, records), name, raw);
}

// ─── readiness ─────────────────────────────────────────────────────────

export interface BehaviourStatus extends TypeStatus {
  name: string;
  brier: number | null;
  ece: number | null;
}

const asPermission = (r: BehaviourRecord): PermissionRecord => ({
  ts: r.ts,
  type: r.category,
  tool: r.behaviour,
  p: r.p!,
  threshold: r.threshold,
  outcome: r.outcome as PermissionRecord["outcome"],
  live: r.live,
  ...(r.auto ? { auto: true } : {}),
  ...(r.source ? { source: r.source } : {}),
  ...(r.mode ? { mode: r.mode } : {}),
});

export function statusFromRecords(name: string, records: BehaviourRecord[], level: "auto" | "ask" | "always_me" = "ask"): BehaviourStatus {
  const { category } = parseBehaviourKey(name)!;
  const labelled = records.filter((r) => isLabelled(r) && r.p !== undefined);
  const s = promotionStatus(labelled.map(asPermission), category, gatesFor(level), false);
  const window = labelled.filter((r) => !r.live).slice(-PROMOTION.window);
  const ps = window.map((r) => r.p!);
  const ys = window.map((r) => (r.outcome === "accepted" ? 1 : 0));
  const e = ece(ps, ys);
  const missing = [...s.missing];
  if (e !== null && e >= MAX_ECE) missing.push(`calibration error ${e.toFixed(3)} (needs under ${MAX_ECE})`);
  if (level === "always_me") missing.push("you set this to always ask you");
  return { ...s, name, missing, ready: missing.length === 0, brier: brier(ps, ys), ece: e };
}

/** Readiness of one behaviour, everywhere (no repo) or in one repo. */
export function behaviourStatus(store: Store, name: string, repo?: string): BehaviourStatus {
  const { behaviour, category } = parseBehaviourKey(name)!;
  const records = store.listBehaviour({ behaviour, category, ...(repo ? { repo } : {}) });
  return statusFromRecords(name, records, trustLevel(store, category, repo));
}

/** Misses among the newest `n` watched guesses it would have acted on. */
export function recentMisses(store: Store, name: string, n: number): number {
  const { behaviour, category } = parseBehaviourKey(name)!;
  return store
    .listBehaviour({ behaviour, category })
    .filter((r) => isLabelled(r) && !r.live && r.p !== undefined && r.p >= r.threshold)
    .slice(-n)
    .filter((r) => r.outcome !== "accepted").length;
}

export function behaviourRepos(store: Store, name: string): string[] {
  const { behaviour, category } = parseBehaviourKey(name)!;
  return [...new Set(store.listBehaviour({ behaviour, category }).flatMap((r) => (r.repo ? [r.repo] : [])))].sort();
}

// ─── modes ─────────────────────────────────────────────────────────────

/** "auto" only if the user turned it on (here, or everywhere) and the category isn't "always me". */
export function behaviourMode(store: Store, name: string, repo?: string): "shadow" | "auto" {
  const k = parseBehaviourKey(name);
  if (!k || trustLevel(store, k.category, repo) === "always_me") return "shadow";
  const modes = store.listBehaviourModes().filter((m) => m.name === name);
  return (repo ? modes.find((m) => m.repo === repo) : undefined)?.mode ?? modes.find((m) => m.repo === "")?.mode ?? "shadow";
}

export function turnOffBehaviour(store: Store, name: string): number {
  const on = store.listBehaviourModes().filter((m) => m.name === name && m.mode === "auto");
  for (const m of on) store.setBehaviourMode(name, m.repo, "shadow");
  return on.length;
}

// ─── outcomes ──────────────────────────────────────────────────────────

/**
 * Write what happened. If Personify had acted and the user reversed it, that behaviour goes straight
 * back to shadow everywhere. Returns its name if it was paused.
 */
export function settle(store: Store, id: string, outcome: BehaviourOutcome, answer?: string): string | undefined {
  const r = store.getBehaviour(id);
  if (!r || r.outcome !== "pending") return undefined;
  store.upsertBehaviour({ ...r, outcome, ...(answer !== undefined ? { answer } : {}) });
  if (!r.auto || outcome === "accepted" || outcome === "noise") return undefined;
  const name = behaviourKey(r.behaviour, r.category);
  if (turnOffBehaviour(store, name) === 0) return undefined;
  markPaused(store, r.behaviour === "done" ? "done" : uiOfCategory(r.category), "you reversed something it did");
  return name;
}

/** Fill in a score without losing a label that landed while the model was thinking. */
export function saveScore(store: Store, id: string, patch: Partial<BehaviourRecord>): BehaviourRecord | undefined {
  const r = store.getBehaviour(id);
  if (!r) return undefined;
  // A label that arrived first could not compare against a choice that didn't exist yet.
  const next: BehaviourRecord = { ...r, ...patch, outcome: r.outcome };
  if (next.behaviour === "question" && next.answer !== undefined && next.choice !== undefined && !next.auto) next.outcome = next.answer === next.choice ? "accepted" : "rejected";
  store.upsertBehaviour(next);
  return next;
}
