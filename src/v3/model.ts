/**
 * The decision model: for one situation of one kind, P(the user wants this checked) and how sure we are.
 *
 *   1. History prior, backed off from the specific to the general: the same situation, then similar
 *      situations of the kind, then the kind, then every kind. Each level is shrunk toward the one above
 *      it by a few pseudo-cases, so a thin level can't swing. Records count by source (review > live >
 *      history > pr_review > quiz), fade with age, and count double in the same repo.
 *   2. Optionally the local model's probability, blended in logit space with a weight fit on training
 *      data (0 when it doesn't help).
 *   3. A per-kind Platt calibrator, regularised toward the pooled fit so a kind with little data is
 *      calibrated like the others.
 *   4. A per-kind confidence threshold below which it abstains (→ ask).
 *
 * Fast path: this file only. No LLM, no I/O.
 */
import { factsOf, type Facts } from "../persona/conditions.js";
import type { CondFeature } from "../persona/types.js";
import { DECISION_KINDS, type DecisionKind } from "./taxonomy.js";
import { isTrainable, OPT_CHECK, type V3Record } from "./record.js";

export const HALF_LIFE_DAYS = 120;
export const SAME_REPO = 2;
/** A case from the other side of a condition the user named ("depends on whether tests exist") counts this much. */
export const OTHER_CONTEXT = 0.1;
/** Pseudo-cases each level is shrunk toward the level above by. */
export const SHRINK = { kind: 4, similar: 3, exact: 2 };
const MS_DAY = 86_400_000;
/** The calibrators learn from at most this many newest records. */
export const CAL_WINDOW = 1500;
/** Strength of the pull toward the pooled fit, in pseudo-cases. */
export const POOL_STRENGTH = 25;
/** Abstain unless the served confidence reaches this (per kind, from training data). */
export const TARGET_ACC = 0.85;
export const DEFAULT_THRESHOLD = 0.9;
const MIN_FOR_THRESHOLD = 15;

const STOP = new Set(["a", "an", "the", "of", "to", "in", "on", "for", "and", "or", "it", "is", "was", "files", "file"]);

export function tokens(context: string): string[] {
  return context
    .toLowerCase()
    .replace(/\d+/g, "#")
    .split(/[^a-z#*]+/)
    .filter((t) => t.length > 0 && !STOP.has(t));
}

/** The "exact situation" key: kind and the first few words of the one-liner, numbers blurred. */
export const signature = (kind: string, context: string): string => `${kind}|${tokens(context).slice(0, 4).join(" ")}`;

interface Item {
  kind: DecisionKind;
  repo?: string;
  t: number;
  sig: string;
  tok: Set<string>;
  y: number; // 1 = check
  w: number;
  /** A quiz answer: it trains, but is never counted as something they did. */
  quiz: boolean;
  /** The features of its situation that a condition can name. */
  facts: Facts;
}

const toItem = (r: V3Record): Item => ({
  kind: r.kind,
  ...(r.repo ? { repo: r.repo } : {}),
  t: Date.parse(r.ts),
  sig: signature(r.kind, r.context),
  tok: new Set(tokens(r.context)),
  y: r.choice === OPT_CHECK ? 1 : 0,
  w: r.weight,
  quiz: r.source === "quiz",
  facts: factsOf(r.situation),
});

/** How much "you said yes, then took it back a day later" adds to P(check), at most. */
export const LATER_WEIGHT = 0.5;
const LATER_SHRINK = 4;

/** Whether a choice they let stand held up a day later: a label of its own, apart from the choice. */
interface Later {
  kind: DecisionKind;
  repo?: string;
  t: number;
  sig: string;
  tok: Set<string>;
  facts: Facts;
  /** 1 = taken back, 0.5 = reworked, 0 = still there. */
  regret: number;
  w: number;
}

/** Only what the person did counts: an agent changing its own work later says nothing about their judgment. */
function toLater(r: V3Record): Later | undefined {
  const a = r.after;
  if (!a || r.choice === OPT_CHECK || a.by === "agent") return undefined;
  const regret = a.status === "reverted" || a.status === "deleted" ? 1 : a.status === "edited" ? 0.5 : 0;
  return { kind: r.kind, ...(r.repo ? { repo: r.repo } : {}), t: Date.parse(r.ts), sig: signature(r.kind, r.context), tok: new Set(tokens(r.context)), facts: factsOf(r.situation), regret, w: r.weight };
}

/** What the user said each kind depends on. */
export type Conditions = Map<DecisionKind, Set<CondFeature>>;

function addCondition(c: Conditions, r: V3Record): void {
  if (!r.condition?.features.length) return;
  const set = c.get(r.kind) ?? new Set<CondFeature>();
  for (const f of r.condition.features) set.add(f);
  c.set(r.kind, set);
}

/** Does this case sit on the other side of something they said it depends on? */
const otherSide = (conds: Set<CondFeature> | undefined, a: Facts, b: Facts): boolean => {
  if (!conds) return false;
  for (const f of conds) if (a[f] !== undefined && b[f] !== undefined && a[f] !== b[f]) return true;
  return false;
};

export interface Situation {
  kind: DecisionKind;
  repo?: string;
  /** Redacted one-liner. */
  context: string;
  /** For age; default now. */
  ts?: string;
  /** For the conditions they named. */
  facts?: Facts;
}

export type Level = "exact" | "similar" | "kind" | "global" | "none";

export interface Prior {
  /** P(check), shrunk down the levels. */
  p: number;
  /** The deepest level with evidence of its own. */
  level: Level;
  /** Weighted cases at that level, and how many of them were "check" (for an exact match, counted without quiz answers). */
  n: number;
  check: number;
  /** Cases of the kind and of the exact situation, unweighted by source and without quiz answers, for the evidence line. */
  kindN: number;
  exactN: number;
  /** Cases of the kind where they pushed back, unweighted. */
  kindCheck: number;
  /** Similar choices they let stand and then looked at a day later: how many, and how many they took back. */
  later?: { n: number; regretted: number };
}

const jaccard = (a: Set<string>, b: Set<string>): number => {
  if (a.size === 0 || b.size === 0) return 0;
  let i = 0;
  for (const t of a) if (b.has(t)) i++;
  return i / (a.size + b.size - i);
};

export interface Platt {
  a: number;
  b: number;
}

const sigmoid = (z: number): number => 1 / (1 + Math.exp(-z));
const logit = (p: number): number => Math.log(Math.min(0.995, Math.max(0.005, p)) / (1 - Math.min(0.995, Math.max(0.005, p))));

export interface KindFit extends Platt {
  /** Training cases the fit saw. */
  n: number;
  /** Abstain below this confidence. */
  thr: number;
}

export interface V3Model {
  items: Item[];
  byKind: Map<DecisionKind, Item[]>;
  global: Platt;
  kinds: Record<DecisionKind, KindFit>;
  /** Weight on the local model's logit. 0 = ignore it. */
  blend: number;
  /** Trainable records the model has seen. */
  size: number;
  conditions: Conditions;
  later: Later[];
}

/** Chronological; `upto` limits the pool to items strictly before the situation's time (for honest back-tests). */
export function rawPrior(m: Pick<V3Model, "items" | "byKind"> & { conditions?: Conditions; later?: Later[] }, s: Situation, upto?: number): Prior {
  const now = s.ts ? Date.parse(s.ts) : Date.now();
  const cut = upto ?? Infinity;
  const sig = signature(s.kind, s.context);
  const tok = new Set(tokens(s.context));
  const decay = (t: number): number => 0.5 ** (Math.max(0, now - t) / MS_DAY / HALF_LIFE_DAYS);
  let gW = 0;
  let gY = 0;
  for (let i = 0; i < m.items.length && i < cut; i++) {
    const it = m.items[i]!;
    const w = it.w * decay(it.t) * (s.repo && it.repo === s.repo ? SAME_REPO : 1);
    gW += w;
    gY += w * it.y;
  }
  const pG = (gY + 1) / (gW + 2);

  let kW = 0;
  let kY = 0;
  let sW = 0;
  let sY = 0;
  let eW = 0;
  let eY = 0;
  let kN = 0;
  let kC = 0;
  let eN = 0;
  let eCheck = 0;
  const kind = m.byKind.get(s.kind) ?? [];
  for (const it of kind) {
    const idx = (it as Item & { i?: number }).i ?? 0;
    if (idx >= cut) break;
    const apart = s.facts !== undefined && otherSide(m.conditions?.get(s.kind), s.facts, it.facts);
    const w = it.w * decay(it.t) * (s.repo && it.repo === s.repo ? SAME_REPO : 1) * (apart ? OTHER_CONTEXT : 1);
    kW += w;
    kY += w * it.y;
    // "3 of 4" counts only cases from this side of the condition.
    const real = it.quiz || apart ? 0 : 1;
    kN += real;
    kC += real * it.y;
    const sim = jaccard(tok, it.tok);
    if (sim > 0) {
      sW += w * sim;
      sY += w * sim * it.y;
    }
    if (it.sig === sig) {
      eW += w;
      eY += w * it.y;
      eN += real;
      eCheck += real * it.y;
    }
  }
  const pK = (kY + SHRINK.kind * pG) / (kW + SHRINK.kind);
  const pS = (sY + SHRINK.similar * pK) / (sW + SHRINK.similar);
  const pHeld = (eY + SHRINK.exact * pS) / (eW + SHRINK.exact);
  // The second label: choices like this one that didn't hold up raise the chance they'd want it checked.
  let lW = 0;
  let lR = 0;
  let lN = 0;
  let lC = 0;
  for (const l of m.later ?? []) {
    if (l.kind !== s.kind || l.t > now || (s.facts !== undefined && otherSide(m.conditions?.get(s.kind), s.facts, l.facts))) continue;
    const sim = l.sig === sig ? 2 : jaccard(tok, l.tok);
    if (sim <= 0) continue;
    const w = l.w * sim * decay(l.t) * (s.repo && l.repo === s.repo ? SAME_REPO : 1);
    lW += w;
    lR += w * l.regret;
    lN++;
    if (l.regret === 1) lC++;
  }
  const pE = pHeld + (1 - pHeld) * LATER_WEIGHT * (lR / (lW + LATER_SHRINK));
  const later = lN ? { later: { n: lN, regretted: lC } } : {};
  if (eN >= 2) return { p: pE, level: "exact", n: eW, check: eCheck, kindN: kN, exactN: eN, kindCheck: kC, ...later };
  if (sW >= 1) return { p: pE, level: "similar", n: sW, check: sY, kindN: kN, exactN: eN, kindCheck: kC, ...later };
  if (kN >= 1) return { p: pE, level: "kind", n: kW, check: kY, kindN: kN, exactN: eN, kindCheck: kC, ...later };
  return { p: gW > 0 ? pE : 0.5, level: gW > 0 ? "global" : "none", n: gW, check: gY, kindN: kN, exactN: eN, kindCheck: kC, ...later };
}

// ─── calibration ────────────────────────────────────────────────────

export interface Pt {
  p: number;
  y: number;
}

/** Platt scaling, a·logit(p)+b, with an L2 pull toward `prior` worth `strength` pseudo-cases. */
export function fitPlatt(points: Pt[], prior: Platt, strength: number): Platt {
  let a = prior.a;
  let b = prior.b;
  for (let it = 0; it < 30; it++) {
    let ga = strength * (a - prior.a);
    let gb = strength * (b - prior.b);
    let haa = strength;
    let hab = 0;
    let hbb = strength;
    for (const pt of points) {
      const x = logit(pt.p);
      const q = sigmoid(a * x + b);
      const r = q * (1 - q);
      ga += (q - pt.y) * x;
      gb += q - pt.y;
      haa += r * x * x;
      hab += r * x;
      hbb += r;
    }
    const det = haa * hbb - hab * hab || 1e-9;
    const da = (hbb * ga - hab * gb) / det;
    const db = (haa * gb - hab * ga) / det;
    a -= da;
    b -= db;
    if (Math.abs(da) + Math.abs(db) < 1e-7) break;
  }
  return { a: Math.max(0.05, Math.min(4, a)), b: Math.max(-4, Math.min(4, b)) };
}

export const applyPlatt = (f: Platt, p: number): number => Math.min(0.99, Math.max(0.01, sigmoid(f.a * logit(p) + f.b)));

/** Smallest threshold whose confident calls are right TARGET_ACC of the time; DEFAULT_THRESHOLD when the data can't say. */
export function pickThreshold(scored: { conf: number; right: boolean }[]): number {
  for (let t = 0.6; t <= 0.96; t += 0.02) {
    const sel = scored.filter((s) => s.conf >= t);
    if (sel.length >= MIN_FOR_THRESHOLD && sel.filter((s) => s.right).length / sel.length >= TARGET_ACC) return Math.round(t * 100) / 100;
  }
  return DEFAULT_THRESHOLD;
}

const emptyKinds = (g: Platt): Record<DecisionKind, KindFit> => Object.fromEntries(DECISION_KINDS.map((k) => [k, { ...g, n: 0, thr: DEFAULT_THRESHOLD }])) as Record<DecisionKind, KindFit>;

function index(items: Item[]): Map<DecisionKind, Item[]> {
  const by = new Map<DecisionKind, Item[]>();
  items.forEach((it, i) => {
    (it as Item & { i?: number }).i = i;
    const l = by.get(it.kind) ?? [];
    l.push(it);
    by.set(it.kind, l);
  });
  return by;
}

export interface BuildOptions {
  /** Weight on the local model (fit elsewhere). */
  blend?: number;
}

/** Trainable records, oldest first, are the pool; calibrators are fit on the newest CAL_WINDOW of them, each predicted from the records before it. */
export function buildModel(records: V3Record[], opts: BuildOptions = {}): V3Model {
  const sorted = records.filter((r) => isTrainable(r) && !r.features.prereview).sort((a, b) => a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id));
  const items = sorted.map(toItem);
  const byKind = index(items);
  const conditions: Conditions = new Map();
  for (const r of records) addCondition(conditions, r);
  const later = records.flatMap((r) => toLater(r) ?? []);
  const base = { items, byKind, conditions, later };
  const start = Math.max(1, items.length - CAL_WINDOW);
  const preq: { kind: DecisionKind; p: number; y: number }[] = [];
  for (let i = start; i < items.length; i++) {
    const r = sorted[i]!;
    preq.push({ kind: r.kind, p: rawPrior(base, { kind: r.kind, ...(r.repo ? { repo: r.repo } : {}), context: r.context, ts: r.ts, facts: items[i]!.facts }, i).p, y: items[i]!.y });
  }
  const global = fitPlatt(preq, { a: 1, b: 0 }, 5);
  const kinds = emptyKinds(global);
  for (const k of DECISION_KINDS) {
    const mine = preq.filter((x) => x.kind === k);
    if (mine.length === 0) continue;
    const f = fitPlatt(mine, global, POOL_STRENGTH);
    const scored = mine.map((x) => {
      const p = applyPlatt(f, x.p);
      return { conf: Math.max(p, 1 - p), right: p >= 0.5 === (x.y === 1) };
    });
    kinds[k] = { ...f, n: mine.length, thr: pickThreshold(scored) };
  }
  return { ...base, global, kinds, blend: opts.blend ?? 0, size: items.length };
}

/** Add a freshly labelled record without refitting (calibrators refit on the next buildModel). */
export function addRecord(m: V3Model, r: V3Record): void {
  addCondition(m.conditions, r);
  const held = toLater(r);
  if (held) m.later.push(held);
  if (!isTrainable(r)) return;
  const it = toItem(r);
  const last = m.items.at(-1);
  if (last && it.t < last.t) it.t = last.t; // keep the pool in time order
  (it as Item & { i?: number }).i = m.items.length;
  m.items.push(it);
  const l = m.byKind.get(it.kind) ?? [];
  l.push(it);
  m.byKind.set(it.kind, l);
  m.size = m.items.length;
}

export interface Prediction {
  kind: DecisionKind;
  /** Calibrated P(the user wants this checked). */
  pCheck: number;
  /** Probability of the side it picks, 0.5 to 1. */
  confidence: number;
  pick: "proceed" | "check";
  threshold: number;
  /** Below the kind's threshold: ask rather than guess. */
  abstain: boolean;
  prior: Prior;
  /** The local model was used. */
  usedModel: boolean;
}

export function predict(m: V3Model, s: Situation, local?: number): Prediction {
  const prior = rawPrior(m, s);
  let raw = prior.p;
  const usedModel = local !== undefined && m.blend > 0;
  if (usedModel) raw = sigmoid((1 - m.blend) * logit(raw) + m.blend * logit(local!));
  const fit = m.kinds[s.kind];
  const pCheck = prior.level === "none" ? 0.5 : applyPlatt(fit, raw);
  const confidence = Math.max(pCheck, 1 - pCheck);
  return { kind: s.kind, pCheck, confidence, pick: pCheck >= 0.5 ? "check" : "proceed", threshold: fit.thr, abstain: prior.level === "none" || confidence < fit.thr, prior, usedModel };
}

/** Blend weight that minimises Brier on cases that have both the history prior and the model's probability (0 unless it helps by `min`). */
export function fitBlend(cases: { pHist: number; pModel: number; y: number }[], min = 0.002): number {
  if (cases.length < 20) return 0;
  const brier = (w: number): number => cases.reduce((s, c) => s + (sigmoid((1 - w) * logit(c.pHist) + w * logit(c.pModel)) - c.y) ** 2, 0) / cases.length;
  const b0 = brier(0);
  let best = 0;
  let bb = b0;
  for (let w = 0.1; w <= 0.5001; w += 0.1) {
    const b = brier(w);
    if (b < bb - 1e-12) [best, bb] = [w, b];
  }
  return b0 - bb >= min ? Math.round(best * 10) / 10 : 0;
}

/** "3 of 4": real counts of cases, for the exact situation when there is one, else for the kind. */
export const evidenceCount = (p: Prediction): string => {
  const { prior } = p;
  return prior.level === "exact" ? `${prior.check} of ${prior.exactN}` : `${prior.kindCheck} of ${prior.kindN}`;
};
