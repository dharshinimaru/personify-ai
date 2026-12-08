/** Numbers for `personify eval`: per-predictor metrics and a paired bootstrap over sessions. */
import { brier, ece } from "../core/calibration/metrics.js";
import { renderQuizBlock, type QuizBlock } from "./quizPredict.js";

export const ACT_AT = 0.9;
export const MIN_CASES = 30;

export type EvalKind = "permission" | "done" | "question" | "work" | "quiz";

export const KIND_LABEL: Record<EvalKind, string> = {
  permission: "permission prompts",
  done: "done claims",
  question: "agent questions",
  work: "edits you later changed or sent back",
  quiz: "deep-quiz picks (30% held out)",
};

/** One held-out decision, as both predictors saw it. */
export interface Pair {
  session: string;
  /** Personify: probability, whether it is right to act on it, and whether the event happened. */
  p: number;
  py: boolean;
  held: boolean;
  /** Baseline: the same. `by` differs from `py` only for questions (each picks its own option). */
  b: number;
  by: boolean;
  /** The baseline's `b` after a calibrator fit on its own training-window outputs. */
  bc?: number;
  /** Deep quiz only: the chance of picking right by luck (1 / number of options). */
  chance?: number;
}

export interface PredictorStats {
  n: number;
  brier: number | null;
  ece: number | null;
  accuracy: number | null;
  acts: number;
  /** Share of acts that were right. */
  precision: number | null;
}

export type Verdict = "personify_better" | "tie" | "baseline_better";

export const VERDICT_WORDS: Record<Verdict, string> = { personify_better: "Personify better", tie: "tie", baseline_better: "baseline better" };

export interface KindResult {
  kind: EvalKind;
  n: number;
  /** Cases where the event happened (approved / objected / picked right / sent back). */
  positives: number;
  sessions: number;
  trained: number;
  personify: PredictorStats;
  baseline: PredictorStats;
  /** The baseline after the same pooled calibration Personify gets, fit on its own training outputs. */
  baselineCalibrated?: PredictorStats;
  /** Deep quiz only: average chance of a lucky pick, and whether Personify's accuracy beats it. */
  chance?: number;
  beatsChance?: boolean;
  /** Brier of always guessing the training rate: what no judgment at all scores. */
  baseRateBrier: number | null;
  /** Personify minus baseline: below zero favours Personify. */
  delta: number | null;
  low: number | null;
  high: number | null;
  verdict: Verdict;
  enough: boolean;
  failed: number;
}

export function predictorStats(items: { p: number; y: boolean; held?: boolean }[], isChoice = false): PredictorStats {
  const ps = items.map((i) => i.p);
  const ys = items.map((i) => (i.y ? 1 : 0));
  const acts = items.filter((i) => i.p >= ACT_AT && !i.held);
  const right = items.filter((i) => (isChoice ? i.y : i.p >= 0.5 === i.y)).length;
  return {
    n: items.length,
    brier: brier(ps, ys),
    ece: ece(ps, ys),
    accuracy: items.length ? right / items.length : null,
    acts: acts.length,
    precision: acts.length ? acts.filter((i) => i.y).length / acts.length : null,
  };
}

/** Deterministic, so the same data gives the same interval. */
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

/** Mean paired difference in squared error, with a 95% interval from resampling whole sessions. */
export function bootstrapDelta(pairs: Pair[], reps = 4000, seed = 7): { delta: number; low: number; high: number } | null {
  if (pairs.length === 0) return null;
  const bySession = new Map<string, { sum: number; n: number }>();
  for (const x of pairs) {
    const d = (x.p - Number(x.py)) ** 2 - (x.b - Number(x.by)) ** 2;
    const s = bySession.get(x.session) ?? { sum: 0, n: 0 };
    s.sum += d;
    s.n += 1;
    bySession.set(x.session, s);
  }
  const groups = [...bySession.values()];
  const mean = groups.reduce((a, g) => a + g.sum, 0) / pairs.length;
  const next = rng(seed);
  const means: number[] = [];
  for (let r = 0; r < reps; r++) {
    let sum = 0;
    let n = 0;
    for (let i = 0; i < groups.length; i++) {
      const g = groups[Math.floor(next() * groups.length)]!;
      sum += g.sum;
      n += g.n;
    }
    means.push(sum / n);
  }
  means.sort((a, b) => a - b);
  return { delta: mean, low: means[Math.floor(reps * 0.025)]!, high: means[Math.ceil(reps * 0.975) - 1]! };
}

export function summarizeKind(kind: EvalKind, pairs: Pair[], trained: number, trainRate: number | null, failed = 0): KindResult {
  const enough = pairs.length >= MIN_CASES;
  const sessions = new Set(pairs.map((x) => x.session)).size;
  // The deep quiz is pre-registered against the calibrated baseline; the other kinds against the plain one.
  const boot = bootstrapDelta(kind === "quiz" ? pairs.map((x) => ({ ...x, b: x.bc ?? x.b })) : pairs);
  // One session cannot give an interval, and a handful of cases cannot give a verdict.
  const verdict: Verdict = !enough || !boot || sessions < 2 ? "tie" : boot.high < 0 ? "personify_better" : boot.low > 0 ? "baseline_better" : "tie";
  const isChoice = kind === "question" || kind === "quiz";
  const personify = predictorStats(pairs.map((x) => ({ p: x.p, y: x.py, held: x.held })), isChoice);
  const chance = kind === "quiz" && pairs.length > 0 && pairs.every((x) => x.chance !== undefined) ? pairs.reduce((a, x) => a + x.chance!, 0) / pairs.length : undefined;
  return {
    kind,
    n: pairs.length,
    positives: pairs.filter((x) => x.py).length,
    sessions,
    trained,
    personify,
    ...(chance !== undefined ? { chance, beatsChance: (personify.accuracy ?? 0) > chance } : {}),
    baseline: predictorStats(pairs.map((x) => ({ p: x.b, y: x.by })), isChoice),
    ...(pairs.length > 0 && pairs.every((x) => x.bc !== undefined) ? { baselineCalibrated: predictorStats(pairs.map((x) => ({ p: x.bc!, y: x.by })), isChoice) } : {}),
    baseRateBrier: trainRate === null || isChoice ? null : brier(pairs.map(() => trainRate), pairs.map((x) => Number(x.py))),
    delta: boot?.delta ?? null,
    low: boot?.low ?? null,
    high: boot?.high ?? null,
    verdict,
    enough,
    failed,
  };
}

/** False when always guessing the training rate scores as well: no judgment about the case is shown. */
export const beatsBaseRate = (k: KindResult): boolean | null => (k.baseRateBrier === null || k.personify.brier === null ? null : k.personify.brier < k.baseRateBrier - 0.001);

export interface EvalSummary {
  ranAt: string;
  personifyModel: string;
  baselineModel: string;
  kinds: KindResult[];
  /** The deep quiz predicted from your own history: ceiling, reference rows, stack. */
  quizBlock?: QuizBlock;
}

export const EVAL_KEY = "eval_summary";

const num = (x: number | null): string => (x === null ? "n/a" : x.toFixed(3));
const pct = (x: number | null): string => (x === null ? "n/a" : `${Math.round(x * 100)}%`);

export function renderEval(s: EvalSummary): string[] {
  const lines = [
    "personify eval: Personify against an agent with a memory file of your notes",
    "",
    `  Personify: your history + ${s.personifyModel} + calibration + gates. Baseline: ${s.baselineModel} + memory file.`,
    "  Both learned from the older 70% only and were scored on the newest 30%.",
    "",
    `  ${"decision".padEnd(38)} ${"predictor".padEnd(22)} ${"n".padStart(4)} ${"Brier".padStart(6)} ${"ECE".padStart(6)} ${"acc".padStart(5)} ${"acts".padStart(5)} ${"right".padStart(6)}`,
  ];
  for (const k of s.kinds) {
    const rows: (readonly [string, PredictorStats])[] = [["Personify", k.personify], ["baseline", k.baseline], ...(k.baselineCalibrated ? [["baseline + calibration", k.baselineCalibrated] as const] : [])];
    for (const [who, m] of rows) {
      lines.push(`  ${(who === "Personify" ? KIND_LABEL[k.kind] : "").padEnd(38)} ${who.padEnd(22)} ${String(m.n).padStart(4)} ${num(m.brier).padStart(6)} ${num(m.ece).padStart(6)} ${pct(m.accuracy).padStart(5)} ${String(m.acts).padStart(5)} ${pct(m.precision).padStart(6)}`);
    }
    const interval = k.delta === null ? "no cases" : `Brier difference ${k.delta >= 0 ? "+" : ""}${k.delta.toFixed(4)} [${k.low!.toFixed(4)}, ${k.high!.toFixed(4)}] over ${k.sessions} session(s)`;
    const lucky = k.chance === undefined ? "" : ` Compared with the baseline + calibration row. Its top pick was right ${pct(k.personify.accuracy)} of the time; picking at random would be ${pct(k.chance)}${k.beatsChance ? "" : " (Personify does no better than that)"}.`;
    const why = !k.enough ? ` (not enough data: ${k.n} cases, needs ${MIN_CASES})` : "";
    lines.push(`    verdict: ${VERDICT_WORDS[k.verdict]}${why}. ${interval}. Event happened in ${k.positives} of ${k.n}${k.baseRateBrier === null ? "" : `; always guessing the old rate scores ${num(k.baseRateBrier)}${beatsBaseRate(k) === false ? " (Personify does no better than that)" : ""}`}.${lucky}${k.failed ? ` ${k.failed} case(s) the model failed on were left out.` : ""}`);
  }
  if (s.quizBlock) lines.push(...renderQuizBlock(s.quizBlock));
  return lines;
}
