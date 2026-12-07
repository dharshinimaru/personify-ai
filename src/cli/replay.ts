/**
 * `personify replay`: score past permission prompts with the local model, in time order, so
 * calibration and the promotion numbers have real data on day one.
 *
 * Honesty rules:
 *  - History is split by time. Rules used for scoring come only from the oldest 70% of permission
 *    decisions (a rule whose sources reach into the newest 30% is not used). Only the newest 30% is replayed.
 *  - Replay runs in time order through the same LocalDecider the daemon uses: decide in shadow, then
 *    report the real answer. Calibration only ever sees outcomes earlier than the prediction.
 *  - Records are appended to permission-log.jsonl with `source: "replay"`. Replayed history can never
 *    make a type READY on its own (see PROMOTION.minLive in autoAnswer.ts).
 * Nothing leaves the machine: scoring is the local model. Any engine failure stops the replay.
 */
import { signalBreakdown, type SignalBreakdown } from "../ingest/decisions.js";
import { LocalDecider } from "../daemon/localDecider.js";
import { ActionPrior, isPermissionDecision, priorFromDecisions } from "../daemon/actionPrior.js";
import type { ScoringEngine } from "../daemon/localScoring.js";
import { OllamaScoringEngine } from "../daemon/localScoring.js";
import { appendRecord, blockedOnlyByLive, PROMOTION, promotionStatus, readRecords, TYPE_LABEL, wouldAnswer, type PermissionRecord, type TypeStatus } from "../daemon/autoAnswer.js";
import type { Store } from "../daemon/store.js";
import type { Decision, DecisionType } from "../shared/schema.js";
import { createLocalLlm, resolveLocalLlmConfig } from "../engine/localLlm.js";
import type { CliEnv } from "./env.js";
import type { DecideRequest } from "../shared/decision.js";
import { metricsFor, type TypeMetrics } from "./replayMetrics.js";

export const SOURCE_SHARE = 0.7;
export const MIN_PERMISSION_DECISIONS = 10;
export const DEFAULT_LIMIT = 200;
/**
 * The newest answers of the older share, scored first (and not counted) so the calibrator has labels
 * before the first replayed prompt. Without them it starts empty and reads easy approvals as doubtful.
 */
export const WARMUP = 150;
const MAX_CONSECUTIVE_FAILURES = 3;

export type ReplayStatus = "ok" | "too_few" | "already_replayed" | "engine_failed";

export interface ReplayResult {
  status: ReplayStatus;
  /** Permission decisions found in history. */
  found: number;
  /** In the rule-source (oldest) share. */
  sourceCount: number;
  replayed: number;
  /** Replayed decisions the engine could not score. */
  failed: number;
  /** Why they failed: distinct reasons (timeout, HTTP error, no JSON + the start of the reply), at most 3. */
  failureReasons: string[];
  rulesUsed: number;
  types: TypeStatus[];
  /** Across everything replayed, all types together. */
  summary: ReplaySummary;
  /** How the whole history was answered: the labelled data every number here rests on. */
  signals: SignalBreakdown;
  /** Acts, precision, abstains, caught refusals, Brier and ECE per permission type. */
  metrics: TypeMetrics[];
  /** Squared error of each replayed prediction, in order (for comparing engines). */
  errors: number[];
  /** Each scored prompt: its decision id, the served probability and the real answer. */
  items?: { id: string; ts: string; p: number; threshold: number; held: boolean; y: boolean }[];
}

export interface ReplaySummary {
  labelled: number;
  wouldAct: number;
  rightWhenActing: number;
  /** Would-act cases the user did not approve: the wrong acts. */
  wrongActs: { what: string; p: number }[];
}

const emptySummary = (): ReplaySummary => ({ labelled: 0, wouldAct: 0, rightWhenActing: 0, wrongActs: [] });

export { isPermissionDecision };

const byTime = (a: Decision, b: Decision): number => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id);

/** Oldest 70% (rule source) and newest 30% (replayed), by timestamp. */
export function splitByTime(decisions: Decision[]): { source: Decision[]; replay: Decision[] } {
  const sorted = decisions.filter(isPermissionDecision).sort(byTime);
  const cut = Math.floor(sorted.length * SOURCE_SHARE);
  return { source: sorted.slice(0, cut), replay: sorted.slice(cut) };
}

/** "Bash: git status" -> a request shaped like the live permission features. */
export function requestFor(d: Decision): DecideRequest {
  const proposed = d.proposed ?? "";
  const i = proposed.indexOf(":");
  const tool = (i > 0 ? proposed.slice(0, i) : proposed).trim().slice(0, 64);
  const what = i > 0 ? proposed.slice(i + 1).trim() : "";
  return {
    user: "local",
    agent: "agt_claude_code",
    domain: "coding",
    state: { event: "permission_request", tool, ...(what ? { command: what } : {}) },
    questions: { approve: { type: "noul", instructions: "Would she approve this command?" } },
    shadow: true,
  };
}

export interface ReplayOptions {
  store: Store;
  /** The .personify directory (permission-log.jsonl lives here). */
  dir: string;
  engine: ScoringEngine;
  /** At most this many (the most recent) decisions are replayed. */
  limit?: number;
  onProgress?: (done: number, total: number) => void;
  /** Blend the model with the user's per-action history (default true). Seeded from the rule-source share only. */
  prior?: boolean;
  /** Evaluate only: skip the already-replayed guard, write nothing to the permission log or the store. */
  dryRun?: boolean;
  /** Learn nothing from the scored prompts themselves: train on the older share only (`personify eval`). */
  frozen?: boolean;
}

/** Calibration points kept in memory, so a dry run never touches the real store. */
const memoryCalibration = (): Pick<Store, "insertCalibrationPoint" | "listCalibrationPoints"> => {
  const pts: ReturnType<Store["listCalibrationPoints"]> = [];
  return { insertCalibrationPoint: (p) => void pts.push(p), listCalibrationPoints: () => [...pts] };
};

export async function replayHistory(o: ReplayOptions): Promise<ReplayResult> {
  const all = o.store.listDecisions().filter(isPermissionDecision);
  const { source, replay: newest } = splitByTime(all);
  const signals = signalBreakdown(o.store.listDecisions());
  const base = { signals, found: all.length, sourceCount: source.length, replayed: 0, failed: 0, failureReasons: [] as string[], rulesUsed: 0, types: [] as TypeStatus[], summary: emptySummary(), metrics: [] as TypeMetrics[], errors: [] as number[] };
  if (all.length < MIN_PERMISSION_DECISIONS) return { status: "too_few", ...base };
  if (!o.dryRun && readRecords(o.dir).some((r) => r.source === "replay")) return { status: "already_replayed", ...base };

  const sourceIds = new Set(source.map((d) => d.id));
  const rules = o.store.listRules({ activeOnly: true }).filter((r) => r.sourceDecisionIds.length > 0 && r.sourceDecisionIds.every((id) => sourceIds.has(id)));
  const targets = newest.slice(-(o.limit ?? DEFAULT_LIMIT));

  let clock = Date.parse(targets[0]?.timestamp ?? "") || Date.now();
  const warmup = source.slice(-WARMUP);
  clock = Date.parse(warmup[0]?.timestamp ?? "") || clock;
  // History before the first scored prompt only; each scored answer is added after its own prediction.
  const prior = o.prior === false ? undefined : priorFromDecisions(source.slice(0, source.length - warmup.length), new ActionPrior());
  const decider = new LocalDecider({
    engine: o.engine,
    store: o.dryRun ? memoryCalibration() : o.store,
    ...(prior ? { prior } : {}),
    rules: (type: DecisionType) => rules.filter((r) => r.decisionType === type).map((r) => r.text),
    now: () => new Date(clock),
  });

  const written: PermissionRecord[] = [];
  const items: NonNullable<ReplayResult["items"]> = [];
  let failed = 0;
  const reasons: string[] = [];
  let consecutive = 0;
  let status: ReplayStatus = "ok";
  const scored = [...warmup, ...targets];
  for (const [i, d] of scored.entries()) {
    o.onProgress?.(i, scored.length);
    const measured = i >= warmup.length;
    if (i === warmup.length) await decider.refit();
    const t = Date.parse(d.timestamp);
    if (Number.isFinite(t)) clock = Math.max(clock, t);
    try {
      const req = requestFor(d);
      const res = await decider.decide(req);
      const answer = res.answers.approve as { value: number };
      const accepted = d.chosen === "accept";
      if (!(measured && o.frozen)) {
        await decider.reportOutcome({ decision_id: res.decision_id, outcome: accepted ? "accepted" : "rejected", finals: { approve: accepted }, signal: "implicit" });
      }
      const rec: PermissionRecord = {
        ts: new Date(clock).toISOString(),
        type: d.type,
        tool: String(req.state.tool),
        what: d.proposed ?? "",
        p: answer.value,
        threshold: res.threshold,
        ...(res.held ? { held: true } : {}),
        outcome: accepted ? "accepted" : "rejected",
        live: false,
        source: "replay",
      };
      if (measured) {
        if (!o.dryRun) appendRecord(o.dir, rec);
        written.push(rec);
        items.push({ id: d.id, ts: d.timestamp, p: rec.p, threshold: rec.threshold, held: !!res.held, y: accepted });
      }
      consecutive = 0;
    } catch (e) {
      failed++;
      const why = failureReason(e);
      if (!reasons.includes(why) && reasons.length < 3) reasons.push(why);
      if (++consecutive >= MAX_CONSECUTIVE_FAILURES) {
        status = "engine_failed";
        break;
      }
    }
  }
  o.onProgress?.(scored.length, scored.length);
  const types = [...new Set(written.map((r) => r.type))].sort().map((t) => promotionStatus(written, t));
  const summary = emptySummary();
  summary.labelled = written.length;
  for (const r of written) {
    if (!wouldAnswer(r)) continue;
    summary.wouldAct++;
    if (r.outcome === "accepted") summary.rightWhenActing++;
    else summary.wrongActs.push({ what: r.what ?? "", p: r.p });
  }
  const metrics = types.map((t) =>
    metricsFor(`permission:${t.type}`, "permission", written.filter((r) => r.type === t.type).map((r) => ({ p: r.p, threshold: r.threshold, ...(r.held ? { held: true } : {}), y: r.outcome === "accepted" }))),
  );
  return { status, found: all.length, sourceCount: source.length, replayed: written.length, failed, failureReasons: reasons, rulesUsed: rules.length, types, summary, signals, metrics, errors: written.map((r) => (r.p - (r.outcome === "accepted" ? 1 : 0)) ** 2), items };
}

/** One line saying why a scoring call failed: timeout, HTTP error, or what the model said instead of JSON. */
export function failureReason(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return "timeout";
  if (/timed out/i.test(msg)) return `timeout (${msg})`;
  if (/HTTP \d+/.test(msg)) return msg.match(/HTTP \d+/)![0]!.replace("HTTP", "HTTP error");
  if (/^(no JSON|no probability|no weights|weights match no option)/.test(msg)) return msg;
  return msg.slice(0, 120) || "unknown error";
}

export function renderReplay(r: ReplayResult): string[] {
  if (r.status === "too_few") {
    return [`  Only ${r.found} past permission prompt(s) with a known answer (need ${MIN_PERMISSION_DECISIONS}). Nothing replayed.`];
  }
  if (r.status === "already_replayed") return ["  Your history was already replayed; not doing it twice."];
  const lines = [
    renderSignals(r.signals),
    `  Replayed ${r.replayed} of your newest past permission prompts (rules came only from the older ${r.sourceCount} of ${r.found}; ${r.rulesUsed} rule${r.rulesUsed === 1 ? "" : "s"} used).`,
  ];
  if (r.status === "engine_failed") {
    lines.push(`  The local model stopped answering after ${r.replayed} prompts (${r.failed} failed). Run \`personify model\` to check it, then \`personify replay\`.`);
  } else if (r.failed > 0) {
    lines.push(`  ${r.failed} prompt(s) could not be scored and were skipped.`);
  }
  for (const why of r.failureReasons) lines.push(`    failed: ${why}`);
  for (const s of r.types) {
    const label = TYPE_LABEL[s.type] ?? s.type;
    const note = blockedOnlyByLive(s) ? "; blocked only by the live minimum" : s.ready ? "" : "; not enough yet";
    lines.push(`    ${label.padEnd(30)} would answer ${String(s.wouldAct).padStart(3)} of ${String(s.labelled).padStart(3)}, right ${s.rightWhenActing} of those ${s.wouldAct}${note}`);
  }
  lines.push(...renderSummary(r.summary));
  if (r.replayed > 0) lines.push(`  Nothing is switched on. Each type still needs ${PROMOTION.minLive} live prompts before it can be offered.`);
  return lines;
}

/** One line: how your history was answered. A history with no refusals cannot show a wrong act. */
export function renderSignals(s: SignalBreakdown): string {
  const parts = [`${s.accepted} accepted`, `${s.rejected} refused`, `${s.interrupted} interrupted`, `${s.corrected} corrected`, `${s.answered} answered`];
  const moved = s.movedOn > 0 ? `; ${s.movedOn} moved on after the action ran (${s.movedOnWithInstruction} with a new instruction, not counted as refusals)` : "";
  return `  Your history: ${parts.join(", ")}${moved}.`;
}

/** Would-act rate, precision and every wrong act, in words. */
export function renderSummary(s: ReplaySummary): string[] {
  if (s.labelled === 0) return [];
  const pct = (a: number, b: number): string => (b === 0 ? "n/a" : `${Math.round((a / b) * 100)}%`);
  const lines = [`    overall: would answer ${s.wouldAct} of ${s.labelled} (${pct(s.wouldAct, s.labelled)}), right ${s.rightWhenActing} of those ${s.wouldAct} (precision ${pct(s.rightWhenActing, s.wouldAct)})`];
  lines.push(s.wrongActs.length === 0 ? "    wrong answers: none" : `    wrong answers: ${s.wrongActs.length}`);
  for (const w of s.wrongActs.slice(0, 10)) lines.push(`      ${w.what || "(unknown)"}  (confidence ${Math.round(w.p * 100)}%, you said no)`);
  return lines;
}

/** Default engine: the local model from config. */
export function defaultEngine(env: CliEnv): ScoringEngine {
  return new OllamaScoringEngine(createLocalLlm(resolveLocalLlmConfig({ dir: env.personifyDir })));
}
