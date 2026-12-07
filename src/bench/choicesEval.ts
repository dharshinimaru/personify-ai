/**
 * OFFLINE BENCHMARK ONLY: Personify's stack against a cloud model with a notes file, on the agent's
 * silent choices. Nothing the daemon or CLI loads imports this (test/noCloudLlm.test.ts walks the graph).
 * The rule that decides pass or fail is pre-registered in CHOICES-REPORT.md and implemented in `verdictOf`.
 *
 *   node dist/bench/choicesEval.js --send-history [--cap USD] [--json <file>]
 *
 * Sends the notes file and short redacted choice summaries to the Claude API, so it asks for the flag.
 * The key is read from the environment and never printed.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { aggregateChoices, applyChoice, choiceCalibrator, choicePrior, observeChoice, scoreChoice, CHOICE_QUESTION } from "../engine/behaviour/choice.js";
import { CHOICE_KINDS, choicePoints, distinctTurns, type ChoiceKind, type ChoicePoint } from "../cli/choices.js";
import { baselineYesNo, memoryFile } from "../cli/evalCore.js";
import { makeEnv } from "../cli/env.js";
import { loadHistory } from "../cli/history.js";
import { USER_ID } from "../cli/init.js";
import { SOURCE_SHARE } from "../cli/replay.js";
import { bootstrapDelta, predictorStats, type Pair, type PredictorStats } from "../cli/evalStats.js";
import { brier } from "../core/calibration/metrics.js";
import { OllamaScoringEngine, type ScoringEngine } from "../daemon/localScoring.js";
import { openSnapshotStore } from "../daemon/store.js";
import { MODELS } from "../engine/benchModels.js";
import { selectActiveRules } from "../engine/doneCheck.js";
import type { LlmClient } from "../engine/llm.js";
import { createLocalLlm, resolveLocalLlmConfig } from "../engine/localLlm.js";
import { CAP_USD, frontierClient } from "./frontierBaseline.js";

/** Pre-registered thresholds: a row needs this much to be judged at all. */
export const MIN_CASES = 30;
export const MIN_REDIRECTS = 5;
const REPS = 4000;
const SEED = 7;

export type Target = "primary" | "broad";
export type Verdict = "personify_better" | "tie" | "frontier_better" | "inconclusive";

export interface Row {
  label: string;
  /** Test-window cases scored by both sides. */
  n: number;
  /** How many of them the user pushed back on (the target's positives). */
  redirects: number;
  trained: number;
  personify: PredictorStats;
  frontier: PredictorStats;
  /** Brier of always guessing the training-window rate. */
  baseRateBrier: number | null;
  /** Personify minus frontier; below zero favours Personify. */
  delta: number | null;
  low: number | null;
  high: number | null;
  sessions: number;
  adequate: boolean;
  beatsBaseRate: boolean | null;
  verdict: Verdict;
}

export interface ChoiceEvalResult {
  ranAt: string;
  frontierModel: string;
  testWindow: { from: string; cases: number; failed: number };
  primary: { rows: Row[]; overall: Row; pass: "PASS" | "FAIL" | "INCONCLUSIVE" };
  broad: { rows: Row[]; overall: Row; pass: "PASS" | "FAIL" | "INCONCLUSIVE" };
}

/** The pre-registered per-row verdict. */
export function verdictOf(adequate: boolean, low: number | null, high: number | null): Verdict {
  if (!adequate || low === null || high === null) return "inconclusive";
  return high < 0 ? "personify_better" : low > 0 ? "frontier_better" : "tie";
}

/** The pre-registered overall rule. */
export function passOf(rows: Row[], overall: Row): "PASS" | "FAIL" | "INCONCLUSIVE" {
  const adequate = rows.filter((r) => r.adequate);
  if (overall.verdict === "frontier_better" || adequate.some((r) => r.verdict === "frontier_better")) return "FAIL";
  const wins = adequate.filter((r) => r.verdict === "personify_better");
  return overall.verdict === "personify_better" && wins.length >= 2 ? "PASS" : "INCONCLUSIVE";
}

const target = (p: ChoicePoint, t: Target): boolean => (t === "primary" ? p.redirected === true : p.redirected === true || p.outcome === "new_instruction");

interface Scored {
  point: ChoicePoint;
  personify: number;
  frontier: number;
}

export interface ChoiceEvalInput {
  points: ChoicePoint[];
  decisions: Parameters<typeof memoryFile>[2];
  episodes: Parameters<typeof memoryFile>[3];
  rules: Parameters<typeof memoryFile>[0];
  redLines: Parameters<typeof memoryFile>[1];
  scoring: ScoringEngine;
  baseline: LlmClient;
  baselineName: string;
  onProgress?: (what: string, i: number, n: number) => void;
}

function row(label: string, scored: Scored[], trainedN: number, trainRate: number | null, cal: { personify: Map<string, number>; frontier: Map<string, number> }, t: Target): Row {
  const pairs: Pair[] = scored.map((s) => {
    const y = target(s.point, t);
    return { session: s.point.sessionId, p: cal.personify.get(s.point.id)!, py: y, held: false, b: cal.frontier.get(s.point.id)!, by: y };
  });
  const boot = bootstrapDelta(pairs, REPS, SEED);
  const redirects = pairs.filter((x) => x.py).length;
  const sessions = new Set(pairs.map((x) => x.session)).size;
  const adequate = pairs.length >= MIN_CASES && redirects >= MIN_REDIRECTS && sessions >= 2;
  const personify = predictorStats(pairs.map((x) => ({ p: x.p, y: x.py })));
  const base = trainRate === null || pairs.length === 0 ? null : brier(pairs.map(() => trainRate), pairs.map((x) => Number(x.py)));
  return {
    label,
    n: pairs.length,
    redirects,
    trained: trainedN,
    personify,
    frontier: predictorStats(pairs.map((x) => ({ p: x.b, y: x.by }))),
    baseRateBrier: base,
    delta: boot?.delta ?? null,
    low: boot?.low ?? null,
    high: boot?.high ?? null,
    sessions,
    adequate,
    beatsBaseRate: base === null || personify.brier === null ? null : personify.brier < base - 0.001,
    verdict: verdictOf(adequate, boot?.low ?? null, boot?.high ?? null),
  };
}

export async function runChoiceEval(o: ChoiceEvalInput): Promise<Omit<ChoiceEvalResult, "ranAt" | "frontierModel">> {
  const scorable = o.points.filter((p) => p.redirected !== undefined);
  const stamps = [...new Set(scorable.map((p) => p.ts))].sort();
  const cut = stamps[Math.floor(stamps.length * SOURCE_SHARE)] ?? "";
  const train = scorable.filter((p) => p.ts < cut);
  const test = scorable.filter((p) => p.ts >= cut);

  // What each side may know: only the older share.
  const trainIds = new Set(o.decisions.filter((d) => d.timestamp < cut).map((d) => d.id));
  const mine = o.rules.filter((r) => r.sourceDecisionIds.length > 0 && r.sourceDecisionIds.every((id) => trainIds.has(id)));
  const notes = memoryFile(mine, o.redLines, o.decisions, o.episodes, cut);
  const situation = (p: ChoicePoint) => ({ event: "agent_choice", kind: p.kind, agent_did: p.did, ...(p.repo ? { repo: p.repo } : {}) });

  let failed = 0;
  const personifyRaw = async (p: ChoicePoint, earlier: ChoicePoint[]): Promise<number> => {
    const prior = choicePrior(p.kind, p.repo, aggregateChoices(earlier));
    return scoreChoice(o.scoring, { kind: p.kind, did: p.did, ...(p.repo ? { repo: p.repo } : {}) }, prior, selectActiveRules(mine, p.repo, 8));
  };
  const frontierRaw = (p: ChoicePoint): Promise<number> => baselineYesNo(o.baseline, notes, situation(p), CHOICE_QUESTION);

  // Training window: raw outputs of each side, which is what each side's calibrator learns from.
  const trainRaw: { point: ChoicePoint; personify?: number; frontier?: number }[] = [];
  for (const [i, p] of train.entries()) {
    o.onProgress?.("training window", i, train.length);
    const r: { point: ChoicePoint; personify?: number; frontier?: number } = { point: p };
    try {
      r.personify = await personifyRaw(p, train.filter((e) => e.ts < p.ts));
    } catch {
      /* teaches nothing */
    }
    try {
      r.frontier = await frontierRaw(p);
    } catch {
      /* teaches nothing */
    }
    trainRaw.push(r);
  }

  // Test window: both raws per case; a case either side fails on is left out of both.
  const scored: Scored[] = [];
  const trainRows = train;
  for (const [i, p] of test.entries()) {
    o.onProgress?.("test window", i, test.length);
    try {
      scored.push({ point: p, personify: await personifyRaw(p, trainRows), frontier: await frontierRaw(p) });
    } catch {
      failed++;
    }
  }

  // The same pooled calibrator class for both, fit on that side's own training outputs, once per target.
  const evaluate = async (t: Target): Promise<{ rows: Row[]; overall: Row; pass: "PASS" | "FAIL" | "INCONCLUSIVE" }> => {
    const fit = async (side: "personify" | "frontier"): Promise<Map<string, number>> => {
      const c = choiceCalibrator();
      for (const r of trainRaw) if (r[side] !== undefined) await observeChoice(c, r[side]!, target(r.point, t));
      await c.refitPriors();
      const out = new Map<string, number>();
      for (const s of scored) out.set(s.point.id, await applyChoice(c, s[side]));
      return out;
    };
    const cal = { personify: await fit("personify"), frontier: await fit("frontier") };
    const rate = (ps: ChoicePoint[]): number | null => (ps.length ? ps.filter((p) => target(p, t)).length / ps.length : null);
    const rows = CHOICE_KINDS.map((k: ChoiceKind) => row(k.replace(/_/g, " "), scored.filter((s) => s.point.kind === k), train.filter((p) => p.kind === k).length, rate(train.filter((p) => p.kind === k)), cal, t));
    // Overall: one case per turn (the first kind it shows), so a turn isn't counted twice.
    const first = new Set(distinctTurns(scored.map((s) => s.point)).map((p) => p.id));
    const dTrain = distinctTurns(train);
    const overall = row("all choices (one per turn)", scored.filter((s) => first.has(s.point.id)), dTrain.length, rate(dTrain), cal, t);
    return { rows, overall, pass: passOf(rows, overall) };
  };

  return { testWindow: { from: cut, cases: scored.length, failed }, primary: await evaluate("primary"), broad: await evaluate("broad") };
}

const num = (x: number | null): string => (x === null ? "n/a" : x.toFixed(3));
const VERDICT_WORDS: Record<Verdict, string> = { personify_better: "Personify better", tie: "tie", frontier_better: "frontier better", inconclusive: "inconclusive (not enough data)" };

export function renderChoiceEval(r: ChoiceEvalResult): string[] {
  const out = [
    `choice-point eval: Personify stack vs ${r.frontierModel} + notes + calibration`,
    `  Test window from ${r.testWindow.from}: ${r.testWindow.cases} cases scored by both${r.testWindow.failed ? `, ${r.testWindow.failed} left out (a model failed)` : ""}.`,
  ];
  for (const [name, part] of [["PRIMARY: interrupt, correction or redirect", r.primary], ["SECONDARY (exploratory): also 'moved on with a new instruction'", r.broad]] as const) {
    out.push("", `  ${name}   =>  overall: ${part.pass}`);
    out.push(`  ${"choice".padEnd(28)} ${"n".padStart(4)} ${"redir".padStart(5)} ${"Personify".padStart(9)} ${"frontier".padStart(9)} ${"base rate".padStart(9)}  verdict`);
    for (const x of [...part.rows, part.overall]) {
      const ci = x.delta === null ? "" : `  diff ${x.delta >= 0 ? "+" : ""}${x.delta.toFixed(4)} [${x.low!.toFixed(4)}, ${x.high!.toFixed(4)}]`;
      out.push(`  ${x.label.padEnd(28)} ${String(x.n).padStart(4)} ${String(x.redirects).padStart(5)} ${num(x.personify.brier).padStart(9)} ${num(x.frontier.brier).padStart(9)} ${num(x.baseRateBrier).padStart(9)}  ${VERDICT_WORDS[x.verdict]}${ci}`);
    }
  }
  out.push("", "  Columns are Brier scores (lower is better). n and redir are test-window cases and how many the user pushed back on.");
  return out;
}

async function main(argv: string[]): Promise<number> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!argv.includes("--send-history") || !apiKey) {
    console.log("usage: node dist/bench/choicesEval.js --send-history [--cap USD] [--json <file>]");
    console.log("Sends your notes file and redacted choice summaries to the Claude API. Needs ANTHROPIC_API_KEY.");
    return 1;
  }
  const flag = (f: string): string | undefined => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
  const capArg = flag("--cap") === undefined ? CAP_USD : Number(flag("--cap"));
  if (!Number.isFinite(capArg) || capArg <= 0) {
    console.log("--cap needs a dollar amount above 0.");
    return 1;
  }
  const env = makeEnv(homedir());
  const baseline = frontierClient({ apiKey, cacheDir: join(env.personifyDir, "bench-cache"), capUsd: Math.min(capArg, CAP_USD) });
  const store = openSnapshotStore(env.dbPath);
  try {
    const history = await loadHistory(env, store.getSettings(USER_ID)?.includedRepos ?? []);
    if (history.length === 0) {
      console.log("No history to measure (no repos included at init).");
      return 1;
    }
    const decisions = store.listDecisions().filter((d) => d.source === "history");
    const episodes = history.flatMap((s) => s.episodes).sort((a, b) => a.start.localeCompare(b.start));
    const scoring = new OllamaScoringEngine(createLocalLlm(resolveLocalLlmConfig({ dir: env.personifyDir })));
    let last = "";
    const res = await runChoiceEval({
      points: choicePoints(history),
      decisions,
      episodes,
      rules: store.listRules({ activeOnly: true }),
      redLines: store.getSettings()?.redLines ?? [],
      scoring,
      baseline,
      baselineName: MODELS.haiku,
      onProgress: (what, i, n) => {
        const step = `${what} ${Math.floor((i / Math.max(1, n)) * 4) * 25}%`;
        if (step !== last) process.stderr.write(`${(last = step)}\n`);
      },
    });
    const full: ChoiceEvalResult = { ranAt: new Date().toISOString(), frontierModel: MODELS.haiku, ...res };
    const json = flag("--json");
    if (json) (await import("node:fs")).writeFileSync(json, `${JSON.stringify(full, null, 2)}\n`, { mode: 0o600 });
    console.log(renderChoiceEval(full).join("\n"));
    console.log(`\n  Cloud spend so far: $${baseline.spent().toFixed(4)} (cap $${Math.min(capArg, CAP_USD)}).`);
    return 0;
  } finally {
    store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.argv.slice(2)).then((code) => process.exit(code));
}
