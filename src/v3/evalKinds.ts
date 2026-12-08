/**
 * The per-kind table: for every decision kind, how well does the model predict whether the user lets
 * the agent's choice stand, on cases it has never seen?
 *
 * Rule (written before the first run, see V3-EXPERIMENT.md "Per-kind eval"):
 * - Records are sorted by time. The oldest 70% train, the newest 30% test (quiz answers are never test cases); the model, its calibrators
 *   and thresholds are built from the train part only; nothing is tuned on the test part.
 * - Calibrators and thresholds learn from training cases each predicted from the cases before it.
 * - Per kind: n (train/test), Brier and ECE of P(check), top-1, the share of cases it would answer
 *   (confidence at or above the kind's threshold) and its accuracy there, the user's self-consistency
 *   ceiling where measurable (pairs of cases with the same situation key and a different time), and
 *   three baselines: random (0.5), majority (the train share of the kind), last answer (the newest
 *   train case of the kind, all probability on it).
 * - Verdict per kind: needs 30+ test cases and 2+ repo clusters, else "not enough data". Paired Brier
 *   difference against the better of random and majority, 95% interval from resampling repos (4000
 *   reps, seed 7). Personify better if the interval's upper end is below 0, worse if its lower end is
 *   above 0, otherwise tie.
 */
import { brier, ece } from "../core/calibration/metrics.js";
import { clusterBootstrap } from "../cli/quizPredict.js";
import { buildModel, fitBlend, predict, rawPrior, type V3Model } from "./model.js";
import { isTrainable, OPT_CHECK, type V3Record } from "./record.js";
import { signature } from "./model.js";
import { DECISION_KINDS, type DecisionKind } from "./taxonomy.js";

export const TEST_SHARE = 0.3;
export const MIN_TEST = 30;

export interface KindRow {
  kind: DecisionKind;
  train: number;
  test: number;
  /** Share of test cases the user pushed back on. */
  base: number | null;
  brier: number | null;
  ece: number | null;
  top1: number | null;
  /** Share answered (confidence >= threshold) and accuracy there. */
  coverage: number | null;
  answeredAcc: number | null;
  threshold: number;
  /** Self-consistency: share of same-situation pairs that agree; null below 20 pairs. */
  ceiling: number | null;
  ceilingPairs: number;
  random: { brier: number | null; top1: number | null };
  majority: { brier: number | null; top1: number | null };
  last: { brier: number | null; top1: number | null; n: number };
  /** Personify minus the better of random and majority, Brier. */
  delta: { delta: number; low: number; high: number } | null;
  verdict: "personify_better" | "tie" | "baseline_better" | "not_enough_data";
  /** With the local model blended in (only when run with one). */
  withModel?: { n: number; brier: number | null; baseline: number | null };
}

export interface KindEval {
  total: { train: number; test: number };
  rows: KindRow[];
  /** Weight on the local model (0 = history alone), and how it was chosen. */
  blend: number;
  note: string;
}

const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export function selfConsistency(rs: V3Record[]): { agree: number | null; pairs: number } {
  const g = new Map<string, V3Record[]>();
  for (const r of rs) g.set(signature(r.kind, r.context), [...(g.get(signature(r.kind, r.context)) ?? []), r]);
  let pairs = 0;
  let same = 0;
  for (const l of g.values()) {
    if (l.length < 2) continue;
    // adjacent pairs in time: each case is compared with the one before it
    for (let i = 1; i < l.length; i++) {
      pairs++;
      if (l[i]!.choice === l[i - 1]!.choice) same++;
    }
  }
  return { agree: pairs >= 20 ? same / pairs : null, pairs };
}

export interface EvalOptions {
  /** Local model's P(check) for a case, for the optional stack. Max `modelCap` cases per kind are scored. */
  local?: (r: V3Record) => Promise<number>;
  modelCap?: number;
  onProgress?: (done: number, total: number) => void;
}

export async function evalKinds(all: V3Record[], opts: EvalOptions = {}): Promise<KindEval> {
  const recs = all.filter((r) => isTrainable(r) && !r.features.prereview).sort((a, b) => a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id));
  const cut = Math.floor(recs.length * (1 - TEST_SHARE));
  const train = recs.slice(0, cut);
  // A quiz answer is what they say they would do, not a reaction to anything an agent did: it can teach, never be the test.
  const test = recs.slice(cut).filter((r) => r.source !== "quiz");

  // The local model's weight is fit on the newest 30% of the training cases (their history prior is
  // predicted from the training cases before them), never on test cases.
  let blend = 0;
  let note = "history only (no local model run)";
  let model: V3Model = buildModel(train);
  const modelP = new Map<string, number>();
  if (opts.local) {
    const cap = opts.modelCap ?? 60;
    const tune: V3Record[] = [];
    const tail = train.slice(Math.floor(train.length * 0.7));
    const sample = (xs: V3Record[]): V3Record[] => DECISION_KINDS.flatMap((k) => xs.filter((r) => r.kind === k).slice(-cap));
    const tuneSet = sample(tail);
    const testSet = sample(test);
    const todo = [...tuneSet, ...testSet];
    let done = 0;
    for (const r of todo) {
      try {
        modelP.set(r.id, await opts.local(r));
      } catch {
        /* no opinion */
      }
      opts.onProgress?.(++done, todo.length);
    }
    const idx = new Map(train.map((r, i) => [r.id, i]));
    const cases = tuneSet.flatMap((r) => {
      const p = modelP.get(r.id);
      return p === undefined ? [] : [{ pHist: rawPrior(model, { kind: r.kind, ...(r.repo ? { repo: r.repo } : {}), context: r.context, ts: r.ts }, idx.get(r.id)).p, pModel: p, y: r.choice === OPT_CHECK ? 1 : 0 }];
    });
    blend = fitBlend(cases);
    tune.push(...tuneSet);
    note = `local model blended with weight ${blend} (fit on ${cases.length} late-training cases; ${blend === 0 ? "it did not help, so history alone is used" : "it helped on them"})`;
    model = buildModel(train, { blend });
  }

  const rows: KindRow[] = [];
  for (const kind of DECISION_KINDS) {
    const tr = train.filter((r) => r.kind === kind);
    const te = test.filter((r) => r.kind === kind);
    const ys = te.map((r) => (r.choice === OPT_CHECK ? 1 : 0));
    const preds = te.map((r) => predict(model, { kind, ...(r.repo ? { repo: r.repo } : {}), context: r.context, ts: r.ts }, modelP.get(r.id)));
    const ps = preds.map((p) => p.pCheck);
    const rate = tr.length ? (tr.filter((r) => r.choice === OPT_CHECK).length + 1) / (tr.length + 2) : 0.5;
    const majorityIsCheck = rate >= 0.5;
    const lastTrain = tr.at(-1);
    const lastY = lastTrain ? (lastTrain.choice === OPT_CHECK ? 1 : 0) : undefined;
    const confident = preds.map((p) => !p.abstain);
    const ans = te.map((_, i) => i).filter((i) => confident[i]);
    const cons = selfConsistency(recs.filter((r) => r.kind === kind && r.source !== "quiz"));
    const mine = ps.map((p, i) => (p - ys[i]!) ** 2);
    const rnd = ys.map((y) => (0.5 - y) ** 2);
    const maj = ys.map((y) => (rate - y) ** 2);
    const better = (mean(rnd) ?? 1) <= (mean(maj) ?? 1) ? rnd : maj;
    const clusters = new Set(te.map((r) => r.repo ?? "?"));
    const delta = te.length ? clusterBootstrap(te.map((r, i) => ({ cluster: r.repo ?? "?", d: mine[i]! - better[i]! }))) : null;
    const enough = te.length >= MIN_TEST && clusters.size >= 2;
    const row: KindRow = {
      kind,
      train: tr.length,
      test: te.length,
      base: mean(ys),
      brier: brier(ps, ys),
      ece: ece(ps, ys),
      top1: mean(te.map((_, i) => Number(preds[i]!.pick === (ys[i] === 1 ? "check" : "proceed")))),
      coverage: te.length ? ans.length / te.length : null,
      answeredAcc: mean(ans.map((i) => Number(preds[i]!.pick === (ys[i] === 1 ? "check" : "proceed")))),
      threshold: model.kinds[kind].thr,
      ceiling: cons.agree,
      ceilingPairs: cons.pairs,
      random: { brier: mean(rnd), top1: te.length ? 0.5 : null },
      majority: { brier: mean(maj), top1: mean(ys.map((y) => Number((y === 1) === majorityIsCheck))) },
      last: { brier: lastY === undefined ? null : mean(ys.map((y) => (lastY - y) ** 2)), top1: lastY === undefined ? null : mean(ys.map((y) => Number(y === lastY))), n: lastY === undefined ? 0 : te.length },
      delta,
      verdict: !enough || !delta ? "not_enough_data" : delta.high < 0 ? "personify_better" : delta.low > 0 ? "baseline_better" : "tie",
    };
    if (opts.local) {
      const both = te.map((r, i) => ({ r, i })).filter(({ r }) => modelP.has(r.id));
      if (both.length) {
        const withP = both.map(({ r, i }) => (predict(model, { kind, ...(r.repo ? { repo: r.repo } : {}), context: r.context, ts: r.ts }, modelP.get(r.id)).pCheck - ys[i]!) ** 2);
        const noP = both.map(({ r, i }) => (predict({ ...model, blend: 0 }, { kind, ...(r.repo ? { repo: r.repo } : {}), context: r.context, ts: r.ts }).pCheck - ys[i]!) ** 2);
        row.withModel = { n: both.length, brier: mean(withP), baseline: mean(noP) };
      }
    }
    rows.push(row);
  }
  return { total: { train: train.length, test: test.length }, rows, blend, note };
}

const f = (x: number | null, d = 3): string => (x === null ? "  -  " : x.toFixed(d));
const pct = (x: number | null): string => (x === null ? " - " : `${Math.round(x * 100)}%`);

export function renderKindTable(e: KindEval): string[] {
  const lines = [
    `  Per decision kind (oldest 70% train, newest 30% test, quiz answers not tested: ${e.total.train} / ${e.total.test} cases). ${e.note}`,
    "  Target: the user pushed back on the agent's choice. Brier/ECE are on P(push back); lower is better.",
    "",
    "  kind             train  test  base  Brier  ECE    top1  answers(acc)   ceiling  random  major  last   verdict",
  ];
  for (const r of e.rows) {
    const v = { personify_better: "better", tie: "tie", baseline_better: "worse", not_enough_data: "not enough data" }[r.verdict];
    lines.push(
      `  ${r.kind.padEnd(16)} ${String(r.train).padStart(5)} ${String(r.test).padStart(5)}  ${pct(r.base).padStart(4)}  ${f(r.brier)}  ${f(r.ece)}  ${pct(r.top1).padStart(4)}  ${`${pct(r.coverage)} (${pct(r.answeredAcc)})`.padEnd(13)}  ${(r.ceiling === null ? "n/a" : pct(r.ceiling)).padStart(5)}   ${f(r.random.brier)}  ${f(r.majority.brier)}  ${f(r.last.brier)}  ${v}`,
    );
  }
  return lines;
}
