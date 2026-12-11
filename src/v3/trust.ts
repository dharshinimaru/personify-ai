/**
 * When may a kind act (ask up front, block a stop) instead of only being watched?
 * Both: the user turned it on (`personify auto on <kind>`), and it has earned it on their own live and
 * reviewed calls: enough labelled calls, confident ones right often enough, and calibrated.
 */
import { brier, ece } from "../core/calibration/metrics.js";
import type { Store } from "../daemon/store.js";
import { trustLevel } from "../daemon/trust.js";
import { isKind, type DecisionKind } from "./taxonomy.js";
import { OPT_CHECK, type V3Record } from "./record.js";

export const READY = { minLabelled: 30, minConfident: 15, minPrecision: 0.85, maxEce: 0.1 };
export const modeKey = (kind: DecisionKind): string => `v3:${kind}`;

export interface KindStatus {
  kind: DecisionKind;
  labelled: number;
  confident: number;
  precision: number | null;
  ece: number | null;
  brier: number | null;
  ready: boolean;
  missing: string[];
}

/** The user's own calls on this machine that have both a score and the user's side: one per turn (the first), since one reaction labels them all. */
export function scoredCalls(recs: V3Record[], kind: DecisionKind): V3Record[] {
  const seen = new Set<string>();
  return recs.filter((r) => {
    if (r.kind !== kind || (r.source !== "live" && r.source !== "review") || r.pCheck === undefined || r.choice === undefined) return false;
    // A correction sent in suggests-only mode shaped what happened next: only your review of it counts.
    if (r.source === "live" && r.features.suggested) return false;
    const key = r.source === "review" || r.features.turn === undefined ? r.id : `${r.sessionId}:${r.features.turn}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function kindStatus(store: Pick<Store, "listV3">, kind: DecisionKind): KindStatus {
  const calls = scoredCalls(store.listV3({ kind }), kind);
  const ps = calls.map((r) => r.pCheck!);
  const ys = calls.map((r) => (r.choice === OPT_CHECK ? 1 : 0));
  const conf = calls.filter((r) => !r.unsure);
  const right = conf.filter((r) => (r.pCheck! >= 0.5) === (r.choice === OPT_CHECK)).length;
  const precision = conf.length ? right / conf.length : null;
  const e = ece(ps, ys);
  const missing: string[] = [];
  if (calls.length < READY.minLabelled) missing.push(`${calls.length} of ${READY.minLabelled} labelled calls`);
  if (conf.length < READY.minConfident) missing.push(`${conf.length} of ${READY.minConfident} confident calls`);
  else if (precision !== null && precision < READY.minPrecision) missing.push(`right ${Math.round(precision * 100)}% of confident calls (needs ${Math.round(READY.minPrecision * 100)}%)`);
  if (e !== null && e >= READY.maxEce) missing.push(`calibration error ${e.toFixed(3)} (needs under ${READY.maxEce})`);
  return { kind, labelled: calls.length, confident: conf.length, precision, ece: e, brier: brier(ps, ys), ready: missing.length === 0, missing };
}

export function v3Mode(store: Pick<Store, "listBehaviourModes">, kind: DecisionKind, repo?: string): "auto" | "shadow" {
  const modes = store.listBehaviourModes().filter((m) => m.name === modeKey(kind));
  return (repo ? modes.find((m) => m.repo === repo) : undefined)?.mode ?? modes.find((m) => m.repo === "")?.mode ?? "shadow";
}

/** On, ready, and not marked "always me". */
export function earned(store: Store, kind: DecisionKind, repo?: string): boolean {
  try {
    if (v3Mode(store, kind, repo) !== "auto") return false;
    if (trustLevel(store, kindAsType(kind), repo) === "always_me") return false;
    return kindStatus(store, kind).ready;
  } catch {
    return false;
  }
}

/** The older trust dial speaks DecisionType; the nearest one for a kind. */
export function kindAsType(kind: DecisionKind): "scope" | "file_placement" | "library_choice" | "done_ness" | "destructive" | "ask_or_proceed" {
  switch (kind) {
    case "scope":
      return "scope";
    case "file_placement":
      return "file_placement";
    case "dependency":
      return "library_choice";
    case "done":
      return "done_ness";
    case "risk":
      return "destructive";
    default:
      return "ask_or_proceed";
  }
}

export const parseKind = (s: string): DecisionKind | undefined => (isKind(s) ? s : undefined);
