/**
 * How a kind gets turned on without being asked: the numbers, and the flags kept in the store's kv.
 * A leaf module, so the hook path (consult, engine, daemon) can read the flags cheaply.
 *
 *   auto-on        default on: a kind that passes its Ready checks is switched on, and you are told
 *   suggests only  from day 3: it may add a one-line correction or ask; it never answers, approves or sends back
 *   very sure only permission prompts that pass everything but the calibration check
 */
import type { Store } from "../daemon/store.js";
import { trustLevel } from "../daemon/trust.js";
import type { PermissionRecord } from "../daemon/autoAnswer.js";
import type { AgentName, DecisionType } from "../shared/schema.js";
import type { DecisionKind } from "./taxonomy.js";

const HOUR = 3_600_000;

/** When something useful is turned on in its low-risk form, and what it takes. */
export const DAY3 = {
  /** First look, after `init`. */
  startMs: 72 * HOUR,
  /** Then again this often. */
  repeatMs: 24 * HOUR,
  /** Checked examples needed. */
  minChecked: 15,
  /** Of those it would have acted on: at least this many... */
  minActed: 5,
  /** ...right this often... */
  minPrecision: 0.85,
  /** ...with no miss among the newest this many. */
  cleanTail: 5,
  /** While suggesting, this many misses in the newest `cleanTail` pause it. */
  pauseMisses: 2,
};
export type Day3 = typeof DAY3;

/** Permission prompts that fail only the calibration check. */
export const VERY_SURE = {
  minChecked: 50,
  minPrecision: 0.98,
  /** It answers only where past prompts scored like this one were approved this often. */
  minCalibrated: 0.97,
  /** A score range with fewer past prompts than this proves nothing. */
  minBin: 10,
};

/** A kind paused by what you did is not turned back on by itself before this. */
export const REPAUSE_MS = 24 * HOUR;

type Kv = Pick<Store, "getKv">;
type KvW = Pick<Store, "setKv">;

const AUTO_ON = "settings:auto-on";
export const autoOnEnabled = (store: Kv): boolean => store.getKv(AUTO_ON) !== "off";
export const setAutoOn = (store: KvW, on: boolean): void => store.setKv(AUTO_ON, on ? "on" : "off");

/** Set by `init`, or by the background service the first time it sees an older install. */
export const INIT_AT = "ui:init-at";
export const initAt = (store: Kv): number | undefined => {
  const t = Date.parse(store.getKv(INIT_AT) ?? "");
  return Number.isFinite(t) ? t : undefined;
};

/** You said `off`: it is never turned on by itself again until you say `on`. */
const offKey = (ui: string): string => `ui:user-off:${ui}`;
export const userOff = (store: Kv, ui: string): boolean => store.getKv(offKey(ui)) === "1";
export const setUserOff = (store: KvW, ui: string, off: boolean): void => store.setKv(offKey(ui), off ? "1" : "");

/** `part` is a kind part's mode key ("v3:scope"), a behaviour key ("done_ness") or the work check's. */
const suggestKey = (part: string): string => `ui:suggest:${part}`;
export const suggestFlag = (store: Kv, part: string): boolean => store.getKv(suggestKey(part)) === "1";
export const setSuggest = (store: KvW, part: string, on: boolean): void => store.setKv(suggestKey(part), on ? "1" : "");
/** The flag, and nothing since (auto-on switched off) that takes it back. */
export const suggests = (store: Kv, part: string): boolean => suggestFlag(store, part) && autoOnEnabled(store);

/** A model kind in suggests-only mode, here. */
export function suggestsKind(store: Store, kind: DecisionKind, category: DecisionType, repo?: string): boolean {
  try {
    return suggests(store, `v3:${kind}`) && trustLevel(store, category, repo) !== "always_me";
  } catch {
    return false;
  }
}

// ─── very sure only ────────────────────────────────────────────────────

const cappedKey = (agent: AgentName, type: DecisionType): string => `ui:very-sure:${agent}:${type}`;
export const isCapped = (store: Kv, agent: AgentName, type: DecisionType): boolean => store.getKv(cappedKey(agent, type)) === "1";
export const setCapped = (store: KvW, agent: AgentName, type: DecisionType, on: boolean): void => store.setKv(cappedKey(agent, type), on ? "1" : "");

/** Score ranges, finer where it matters. */
const EDGES = [0, 0.5, 0.8, 0.9, 0.93, 0.95, 0.97, 0.99, Infinity];

export interface Bin {
  from: number;
  to: number;
  n: number;
  approved: number;
}

/**
 * How often you approved prompts it scored in each range. Only watched prompts count: those scores were
 * written down before your answer was known, so the table is out-of-sample.
 */
export function reliability(records: PermissionRecord[], type: DecisionType, window = 100): Bin[] {
  const watched = records.filter((r) => r.type === type && !r.live).slice(-window);
  return EDGES.slice(0, -1).map((from, i) => {
    const to = EDGES[i + 1]!;
    const mine = watched.filter((r) => r.p >= from && r.p < to);
    return { from, to, n: mine.length, approved: mine.filter((r) => r.outcome === "accepted").length };
  });
}

/** The approval rate behind a score, or undefined where there is too little to say. */
export function calibrated(bins: Bin[], p: number, minBin = VERY_SURE.minBin): number | undefined {
  const b = bins.find((x) => p >= x.from && p < x.to);
  return b && b.n >= minBin ? b.approved / b.n : undefined;
}

export const verySure = (bins: Bin[], p: number): boolean => (calibrated(bins, p) ?? 0) >= VERY_SURE.minCalibrated;
