/**
 * Predicting your deep-quiz picks from your own earlier picks, and measuring how well that can work.
 *
 * Everything here is pure: answers in, numbers out. `evalCore` supplies the local model's option
 * probabilities and which answers are held out; nothing is learned from a held-out answer.
 *
 * - Ceiling: how often your own picks agree when you answered the same template more than once.
 * - Reference rows: random, the majority pick per category, and "same template -> my last answer".
 * - History: your past answers to the same template (exact), else the same category, weighted by
 *   recency and same repo, with add-one smoothing.
 * - Stack: a multinomial (conditional) logit over the options, features = template prior, category
 *   prior, same-repo share, repo risk tag x option caution, and the model's option probabilities; fit on
 *   the training answers only, then temperature-calibrated on cross-fitted outputs; abstains below 0.6.
 *
 * Constants are fixed here, before any held-out answer is scored. None is tuned on the test split.
 */
import type { ExtraLabel } from "../engine/behaviour/workTypes.js";
import { templateKey } from "./deepQuiz.js";

export const RECENCY = 0.97;
export const SAME_REPO = 2;
export const ABSTAIN_BELOW = 0.6;
export const L2 = 1;
export const FOLDS = 5;
export const MIN_FIT = 12;
const EPS = 1e-6;

/** One scorable answer: the option picked from a template's fixed options. */
export interface QA {
  id: string;
  ts: string;
  kind: string;
  repo?: string;
  template: string;
  options: string[];
  chosen: string;
  anchored: boolean;
}

export function toQA(l: ExtraLabel): QA {
  return {
    id: l.id,
    ts: l.ts,
    kind: l.choiceKind!,
    ...(l.repo ? { repo: l.repo } : {}),
    template: templateKey(l.choiceKind!, l.options!),
    options: l.options!,
    chosen: l.chosen!,
    anchored: l.anchored === true,
  };
}

const byTime = (a: QA, b: QA): number => a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id);

/** Probabilities aligned with `x.options`. */
export type Dist = number[];

export const RISKY_REPO = /crypto|trad(e|es|er|ers|ing)|lumibot|coin|bitcoin|wallet|defi|forex|quant|exchange/i;
export const riskTag = (repo: string | undefined): 0 | 1 => (repo && RISKY_REPO.test(repo) ? 1 : 0);
/** Options that hold back: ask, stop, leave it, skip, offline only, not done. */
export const CAUTIOUS = /^(ask\b|stop\b|check in|not done|leave\b|skip\b|run only|run it only|move it|keep the change local|keep it in a separate|add a second commit)/i;

// ─── metrics ────────────────────────────────────────────────────────

const argmax = (d: Dist): number => d.reduce((best, p, i) => (p > d[best]! + 1e-12 ? i : best), 0);
export const top1 = (d: Dist, x: QA): boolean => x.options[argmax(d)] === x.chosen;
/** Multiclass Brier: squared distance from the probability vector to what you picked. */
export const brierOf = (d: Dist, x: QA): number => d.reduce((s, p, i) => s + (p - (x.options[i] === x.chosen ? 1 : 0)) ** 2, 0);

const normalise = (d: number[]): Dist => {
  const s = d.reduce((a, b) => a + b, 0);
  return s > 0 ? d.map((p) => p / s) : d.map(() => 1 / d.length);
};

// ─── the ceiling ────────────────────────────────────────────────────

export interface Ceiling {
  /** Share of same-template pairs of answers that picked the same option. Null with no repeats. */
  agree: number | null;
  /** Templates answered more than once. */
  templates: number;
  pairs: number;
  answers: number;
}

/** Only independent answers: ones given with "last time you picked" on screen would agree by construction. */
export function selfConsistency(answers: QA[]): Ceiling {
  const groups = new Map<string, QA[]>();
  for (const a of answers.filter((x) => !x.anchored)) groups.set(a.template, [...(groups.get(a.template) ?? []), a]);
  let pairs = 0;
  let same = 0;
  let templates = 0;
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    templates++;
    for (let i = 0; i < g.length; i++) {
      for (let j = i + 1; j < g.length; j++) {
        pairs++;
        if (g[i]!.chosen === g[j]!.chosen) same++;
      }
    }
  }
  return { agree: pairs ? same / pairs : null, templates, pairs, answers: [...groups.values()].reduce((n, g) => n + g.length, 0) };
}

// ─── what your earlier answers say ──────────────────────────────────

export interface History {
  /** Same template, add-one smoothed. Uniform with no such answers. */
  pt: Dist;
  /** Other templates of the same category, add-one smoothed over the answers that picked one of these options. */
  pc: Dist;
  /** Same template and same repo: share picking each option, minus chance. 0 with none. */
  sr: Dist;
  /** Any answer to the same template? */
  exact: boolean;
}

/** `pool` is the answers you may learn from (never held-out ones). */
export function history(pool: QA[], x: QA): History {
  const sorted = [...pool].sort(byTime);
  const k = x.options.length;
  const age = (i: number): number => RECENCY ** (sorted.length - 1 - i);
  const exactW = new Array<number>(k).fill(0);
  const catW = new Array<number>(k).fill(0);
  const repoW = new Array<number>(k).fill(0);
  let exactN = 0;
  let catN = 0;
  let repoN = 0;
  let exact = false;
  for (const [i, a] of sorted.entries()) {
    const j = x.options.indexOf(a.chosen);
    const w = age(i);
    const sameRepo = x.repo !== undefined && a.repo === x.repo;
    if (a.template === x.template && j >= 0) {
      exact = true;
      const wr = w * (sameRepo ? SAME_REPO : 1);
      exactN += wr;
      exactW[j] = (exactW[j] ?? 0) + wr;
      if (sameRepo) {
        repoN += w;
        repoW[j] = (repoW[j] ?? 0) + w;
      }
    } else if (a.kind === x.kind && j >= 0) {
      const wr = w * (sameRepo ? SAME_REPO : 1);
      catN += wr;
      catW[j] = (catW[j] ?? 0) + wr;
    }
  }
  // Add-one smoothing: every option starts with one imaginary pick.
  const smooth = (c: number[], n: number): Dist => c.map((v) => (1 + v) / (k + n));
  return {
    pt: smooth(exactW, exactN),
    pc: smooth(catW, catN),
    sr: repoW.map((v) => (repoN > 0 ? v / repoN - 1 / k : 0)),
    exact,
  };
}

/** "My history alone": the same template if there is any, else the category. */
export const historyDist = (pool: QA[], x: QA): Dist => {
  const h = history(pool, x);
  return normalise(h.exact ? h.pt : h.pc);
};

// ─── reference predictors ───────────────────────────────────────────

export const randomDist = (x: QA): Dist => x.options.map(() => 1 / x.options.length);

/** The option picked most often in this category (add-one smoothed counts), the first option on a tie. */
export function majorityDist(pool: QA[], x: QA): Dist {
  const c = x.options.map((o) => pool.filter((a) => a.kind === x.kind && a.chosen === o).length);
  return normalise(c.map((v) => v + 1));
}

/** All the probability on the newest earlier answer to the same template; undefined with none. */
export function lastAnswerDist(pool: QA[], x: QA): Dist | undefined {
  const last = [...pool].filter((a) => a.template === x.template).sort(byTime).at(-1);
  return last ? x.options.map((o) => (o === last.chosen ? 1 : 0)) : undefined;
}

// ─── the stack ──────────────────────────────────────────────────────

export const FEATURES = ["template prior", "category prior", "same-repo share", "option is cautious", "risky repo x cautious", "model probability"] as const;
const D = FEATURES.length;

/** One row per option. */
export function features(pool: QA[], x: QA, model: Dist): number[][] {
  const h = history(pool, x);
  const risk = riskTag(x.repo);
  return x.options.map((o, j) => {
    const c = CAUTIOUS.test(o) ? 1 : 0;
    return [Math.log(Math.max(EPS, h.pt[j]!)), Math.log(Math.max(EPS, h.pc[j]!)), h.sr[j]!, c, risk * c, Math.log(Math.max(EPS, model[j]!))];
  });
}

const softmax = (z: number[]): Dist => {
  const m = Math.max(...z);
  return normalise(z.map((v) => Math.exp(v - m)));
};
const dot = (a: number[], b: number[]): number => a.reduce((s, v, i) => s + v * b[i]!, 0);

interface Row {
  X: number[][];
  y: number;
}

/** Newton's method on the L2-penalised conditional-logit likelihood. The options differ per question, so one weight vector scores them all. */
export function fitLogit(rows: Row[], lambda = L2): number[] {
  let w = new Array<number>(D).fill(0);
  const nll = (v: number[]): number => rows.reduce((s, r) => s - Math.log(Math.max(EPS, softmax(r.X.map((f) => dot(v, f)))[r.y]!)), 0) + (lambda / 2) * dot(v, v);
  for (let it = 0; it < 30; it++) {
    const g = w.map((v) => lambda * v);
    const H = Array.from({ length: D }, (_, i) => Array.from({ length: D }, (_, j) => (i === j ? lambda : 0)));
    for (const r of rows) {
      const p = softmax(r.X.map((f) => dot(w, f)));
      const mean = new Array<number>(D).fill(0);
      for (const [o, f] of r.X.entries()) for (let d = 0; d < D; d++) mean[d]! += p[o]! * f[d]!;
      for (let d = 0; d < D; d++) g[d]! += mean[d]! - r.X[r.y]![d]!;
      for (const [o, f] of r.X.entries()) for (let a = 0; a < D; a++) for (let b = 0; b < D; b++) H[a]![b]! += p[o]! * f[a]! * f[b]!;
      for (let a = 0; a < D; a++) for (let b = 0; b < D; b++) H[a]![b]! -= mean[a]! * mean[b]!;
    }
    const step = solve(H, g);
    if (!step) break;
    const base = nll(w);
    let t = 1;
    let next = w.map((v, i) => v - t * step[i]!);
    while (nll(next) > base + 1e-12 && t > 1e-4) {
      t /= 2;
      next = w.map((v, i) => v - t * step[i]!);
    }
    const moved = Math.max(...next.map((v, i) => Math.abs(v - w[i]!)));
    if (nll(next) <= base + 1e-12) w = next;
    if (moved < 1e-7) break;
  }
  return w;
}

/** Gaussian elimination with partial pivoting; undefined if singular. */
function solve(A: number[][], b: number[]): number[] | undefined {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]!]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[p]![c]!)) p = r;
    if (Math.abs(M[p]![c]!) < 1e-12) return undefined;
    [M[c], M[p]] = [M[p]!, M[c]!];
    for (let r = c + 1; r < n; r++) {
      const f = M[r]![c]! / M[c]![c]!;
      for (let k = c; k <= n; k++) M[r]![k]! -= f * M[c]![k]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r]![n]!;
    for (let k = r + 1; k < n; k++) s -= M[r]![k]! * x[k]!;
    x[r] = s / M[r]![r]!;
  }
  return x;
}

/** Temperature that minimises the log loss of z/T on cross-fitted scores. */
export function fitTemperature(scored: { z: number[]; y: number }[]): number {
  const loss = (T: number): number => scored.reduce((s, r) => s - Math.log(Math.max(EPS, softmax(r.z.map((v) => v / T))[r.y]!)), 0);
  let lo = Math.log(0.25);
  let hi = Math.log(4);
  const phi = (Math.sqrt(5) - 1) / 2;
  for (let i = 0; i < 60; i++) {
    const a = hi - phi * (hi - lo);
    const b = lo + phi * (hi - lo);
    if (loss(Math.exp(a)) < loss(Math.exp(b))) hi = b;
    else lo = a;
  }
  return Math.exp((lo + hi) / 2);
}

export interface Stack {
  w: number[];
  T: number;
}

/** Each training answer's features come from the other training answers: it never sees its own pick. */
function trainingRows(train: QA[], model: (x: QA) => Dist): Row[] {
  return train.map((x) => ({ X: features(train.filter((a) => a.id !== x.id), x, model(x)), y: x.options.indexOf(x.chosen) }));
}

/** Weights on the training answers; temperature from cross-fitted scores (each fold scored by weights fit on the others). */
export function trainStack(train: QA[], model: (x: QA) => Dist): Stack | undefined {
  const sorted = [...train].sort(byTime);
  if (sorted.length < MIN_FIT) return undefined;
  const scored: { z: number[]; y: number }[] = [];
  for (let f = 0; f < FOLDS; f++) {
    const inner = sorted.filter((_, i) => i % FOLDS !== f);
    const held = sorted.filter((_, i) => i % FOLDS === f);
    const w = fitLogit(trainingRows(inner, model));
    for (const x of held) scored.push({ z: features(inner, x, model(x)).map((r) => dot(w, r)), y: x.options.indexOf(x.chosen) });
  }
  return { w: fitLogit(trainingRows(sorted, model)), T: fitTemperature(scored) };
}

export const stackDist = (s: Stack, pool: QA[], x: QA, model: Dist): Dist => softmax(features(pool, x, model).map((r) => dot(s.w, r) / s.T));

// ─── scoring a split ────────────────────────────────────────────────

export interface QuizRow {
  name: string;
  /** Null: this predictor has nothing to say on this split (no earlier answer to the same template). */
  n: number | null;
  top1: number | null;
  brier: number | null;
  /** The stack only: share it answered rather than abstained, and its accuracy on those. */
  coverage?: number | null;
  answered?: number | null;
}

export interface QuizSplit {
  label: string;
  train: number;
  test: number;
  /** Held-out answers left out of this split, and why. */
  left: string;
  rows: QuizRow[];
  /** Stack minus last-answer, per-case Brier: mean and 95% interval from resampling repo x kind clusters. */
  stackVsLast?: { delta: number; low: number; high: number } | null;
  stack?: { weights: Record<string, number>; temperature: number };
}

const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Mean of paired per-case differences, 95% interval from resampling whole clusters (4000 reps, seed 7). */
export function clusterBootstrap(diffs: { cluster: string; d: number }[], reps = 4000, seed = 7): { delta: number; low: number; high: number } | null {
  if (diffs.length === 0) return null;
  const groups = new Map<string, { sum: number; n: number }>();
  for (const x of diffs) {
    const g = groups.get(x.cluster) ?? { sum: 0, n: 0 };
    g.sum += x.d;
    g.n++;
    groups.set(x.cluster, g);
  }
  const gs = [...groups.values()];
  const next = rng(seed);
  const means: number[] = [];
  for (let r = 0; r < reps; r++) {
    let sum = 0;
    let n = 0;
    for (let i = 0; i < gs.length; i++) {
      const g = gs[Math.floor(next() * gs.length)]!;
      sum += g.sum;
      n += g.n;
    }
    means.push(sum / n);
  }
  means.sort((a, b) => a - b);
  return { delta: diffs.reduce((a, x) => a + x.d, 0) / diffs.length, low: means[Math.floor(reps * 0.025)]!, high: means[Math.ceil(reps * 0.975) - 1]! };
}

/**
 * Fits on `train` only, scores `test`. `model` is the local model's option probabilities for any answer
 * (train or test): it never sees an answer.
 */
export function scoreSplit(label: string, train: QA[], test: QA[], model: (x: QA) => Dist, left: string): QuizSplit {
  const rows: QuizRow[] = [];
  const row = (name: string, dists: (Dist | undefined)[], extra: Partial<QuizRow> = {}): void => {
    const pairs = test.map((x, i) => ({ x, d: dists[i] })).filter((p): p is { x: QA; d: Dist } => p.d !== undefined);
    rows.push({ name, n: pairs.length || null, top1: mean(pairs.map((p) => Number(top1(p.d, p.x)))), brier: mean(pairs.map((p) => brierOf(p.d, p.x))), ...extra });
  };
  // Random: its expected accuracy is exact (1 / options), not whichever option sorts first.
  rows.push({ name: "random", n: test.length, top1: mean(test.map((x) => 1 / x.options.length)), brier: mean(test.map((x) => brierOf(randomDist(x), x))) });
  row("majority per category", test.map((x) => majorityDist(train, x)));
  const last = test.map((x) => lastAnswerDist(train, x));
  row("same template -> my last answer", last);
  row("my history (template, else category)", test.map((x) => historyDist(train, x)));
  row("model alone", test.map((x) => normalise(model(x).map((p) => Math.max(EPS, p)))));
  const stack = trainStack(train, model);
  const stackDists = stack ? test.map((x) => stackDist(stack, train, x, model(x))) : test.map(() => undefined);
  const confident = stackDists.map((d) => (d ? Math.max(...d) >= ABSTAIN_BELOW : false));
  const answered = test.map((x, i) => ({ x, d: stackDists[i], c: confident[i] })).filter((p) => p.c && p.d);
  row("stack (history + model)", stackDists, stack ? { coverage: test.length ? answered.length / test.length : null, answered: mean(answered.map((p) => Number(top1(p.d!, p.x)))) } : {});
  const diffs = test.flatMap((x, i) => (last[i] && stackDists[i] ? [{ cluster: `${x.repo ?? "?"}:${x.kind}`, d: brierOf(stackDists[i]!, x) - brierOf(last[i]!, x) }] : []));
  return {
    label,
    train: train.length,
    test: test.length,
    left,
    rows,
    stackVsLast: last.some((d) => d) ? clusterBootstrap(diffs) : null,
    ...(stack ? { stack: { weights: Object.fromEntries(FEATURES.map((f, i) => [f, Number(stack.w[i]!.toFixed(3))])), temperature: Number(stack.T.toFixed(3)) } } : {}),
  };
}

// ─── the block ──────────────────────────────────────────────────────

export interface QuizBlock {
  ceiling: Ceiling;
  /** Answers with only a condition ("depends"): nothing to predict, left out. */
  depends: number;
  /** Answers given with the previous pick on screen: kept out of the ceiling and the test splits. */
  anchored: number;
  repeated: QuizSplit;
  unseen: QuizSplit;
}

export interface BlockInput {
  answers: QA[];
  depends: number;
  /** The fixed held-out 30% of answers, and of templates. */
  heldAnswer: (id: string) => boolean;
  heldTemplate: (template: string) => boolean;
  model: (x: QA) => Dist;
  /** Keep only this many (newest) test cases per split. */
  limit?: number;
}

const count = (n: number, what: string): string => (n > 0 ? `${n} ${what}` : "");

export function quizBlock(o: BlockInput): QuizBlock {
  const all = [...o.answers].sort(byTime);
  const cap = (xs: QA[]): QA[] => (o.limit ? xs.slice(-o.limit) : xs);
  const independent = (xs: QA[]): QA[] => xs.filter((x) => !x.anchored);

  // Repeated templates: the fixed 30% of answers is the test; a test answer counts only if its template has a training answer.
  const trainA = all.filter((x) => !o.heldAnswer(x.id));
  const seen = new Set(trainA.map((x) => x.template));
  const heldA = independent(all.filter((x) => o.heldAnswer(x.id)));
  const testA = heldA.filter((x) => seen.has(x.template));

  // Unseen templates: a fixed 30% of templates is the test, every answer to them; none of those templates, and no held-out answer, trains.
  const trainB = all.filter((x) => !o.heldAnswer(x.id) && !o.heldTemplate(x.template));
  const testB = independent(all.filter((x) => o.heldTemplate(x.template)));

  return {
    ceiling: selfConsistency(all),
    depends: o.depends,
    anchored: all.filter((x) => x.anchored).length,
    repeated: scoreSplit("repeated templates (the product's real case)", trainA, cap(testA), o.model, count(heldA.length - testA.length, "held-out answer(s) whose template has no training answer")),
    unseen: scoreSplit("unseen templates (generalisation)", trainB, cap(testB), o.model, count(all.filter((x) => o.heldTemplate(x.template)).length - testB.length, "answer(s) given with the last pick on screen")),
  };
}

// ─── how it reads ───────────────────────────────────────────────────

const pct = (x: number | null | undefined): string => (x === null || x === undefined ? "n/a" : `${Math.round(x * 100)}%`);
const num = (x: number | null | undefined): string => (x === null || x === undefined ? "n/a" : x.toFixed(3));
const sign = (x: number): string => `${x >= 0 ? "+" : ""}${x.toFixed(3)}`;

/** The plain verdict on the two success rules, on the repeated-templates split. */
export function verdictLines(b: QuizBlock): string[] {
  const stack = b.repeated.rows.find((r) => r.name.startsWith("stack"));
  const last = b.repeated.rows.find((r) => r.name.startsWith("same template"));
  if (!stack || stack.brier === null || !last || last.brier === null) return ["    Verdict: no stack or no last-answer row on the repeated-templates split (too few answers), so neither rule can be judged."];
  const out: string[] = [];
  const v = b.repeated.stackVsLast;
  const beats = stack.brier < last.brier;
  out.push(`    Rule 1, Brier: stack ${num(stack.brier)} vs last answer ${num(last.brier)} (${sign(stack.brier - last.brier)}${v ? `, 95% [${sign(v.low)}, ${sign(v.high)}]` : ""}): ${beats ? (v && v.high >= 0 ? "stack is lower, but the interval includes zero, so it is not a clear win" : "the stack beats it") : "the stack does NOT beat it"}.`);
  if (b.ceiling.agree === null || stack.top1 === null) out.push("    Rule 2, accuracy: no repeated templates answered, so there is no ceiling to compare with.");
  else {
    const gap = (b.ceiling.agree - stack.top1) * 100;
    out.push(`    Rule 2, accuracy: stack top-1 ${pct(stack.top1)} vs your self-consistency ${pct(b.ceiling.agree)} (${gap > 0 ? `${gap.toFixed(0)} points below` : `${(-gap).toFixed(0)} points above`}): ${gap <= 10 ? "within 10 points" : "NOT within 10 points"}.`);
  }
  return out;
}

export function renderQuizBlock(b: QuizBlock): string[] {
  const head = `  ${"predictor".padEnd(38)} ${"n".padStart(4)} ${"top-1".padStart(6)} ${"Brier".padStart(6)}`;
  const lines = ["", "  Deep-quiz picks, predicted from your own history (fixed 30% of answers held out; Brier is multiclass, 0 is perfect, lower is better)", ""];
  const c = b.ceiling;
  lines.push(`  CEILING, your self-consistency: ${pct(c.agree)}${c.agree === null ? "" : ` (${c.pairs} same-template pairs across ${c.templates} templates, ${c.answers} independent answers)`}. A predictor can't be expected to beat how often you agree with yourself.`);
  if (b.depends || b.anchored) lines.push(`  Left out: ${b.depends} "depends" answer(s) (no option to predict)${b.anchored ? `; ${b.anchored} answer(s) given with your last pick on screen (not independent, so not in the ceiling or the test splits)` : ""}.`);
  for (const s of [b.repeated, b.unseen]) {
    lines.push("", `  ${s.label}: trained on ${s.train}, tested on ${s.test}${s.left ? ` (${s.left} left out)` : ""}`, head);
    for (const r of s.rows) {
      const tail = r.coverage === undefined ? "" : `  abstains below ${ABSTAIN_BELOW}: answers ${pct(r.coverage)}, right ${pct(r.answered)} of those`;
      lines.push(`  ${r.name.padEnd(38)} ${String(r.n ?? "n/a").padStart(4)} ${pct(r.top1).padStart(6)} ${num(r.brier).padStart(6)}${tail}`);
    }
    if (s.stack) lines.push(`    stack weights: ${Object.entries(s.stack.weights).map(([k, v]) => `${k} ${v}`).join(", ")}; temperature ${s.stack.temperature}`);
    else lines.push("    stack: not fit (too few training answers)");
  }
  lines.push("", ...verdictLines(b), "    The unseen-templates split has no last-answer row (there is no earlier answer to the same template) and no verdict: it only shows how far the stack carries to new questions.");
  return lines;
}
