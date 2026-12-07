/**
 * Replay the three behaviours over past turns, honestly: only the newest 30% is scored, rules come
 * only from decisions in the older 70%, past answers only from earlier turns, and calibration only
 * ever sees outcomes earlier than the prediction it adjusts.
 */
import type { BehaviourKind, BehaviourRecord, DecisionType, Rule, AgentEvent } from "../shared/schema.js";
import type { Store } from "../daemon/store.js";
import type { LlmClient } from "../engine/llm.js";
import type { ScoringEngine } from "../daemon/localScoring.js";
import { DoneCheckDetector, selectActiveRules } from "../engine/doneCheck.js";
import { ObjectionDetector } from "../engine/objection.js";
import { objectsToWork } from "../engine/feedback.js";
import { BASE_RATE } from "../engine/shadow.js";
import { applyCalibrator, calibratorFrom, thresholdFor } from "../engine/behaviour/ledger.js";
import { behaviourKey } from "../engine/behaviour/keys.js";
import { changedPath, changesSomething, describeChange, objectionCategory } from "../engine/behaviour/objection.js";
import { rewriteNote, rewritesOf } from "../ingest/rewrites.js";
import { neverAnswerReason, questionCategory, questionFromText, questionsFromTool, scoreQuestion, similarLabel, type AgentQuestion, type PastAnswer } from "../engine/behaviour/question.js";
import { replyChoice } from "../engine/behaviour/label.js";
import { neverAutoReason, permissionType } from "../daemon/autoAnswer.js";
import { sanitizeToolInput } from "../daemon/normalize/claudeCode.js";
import { redactSummary } from "../ingest/decisions.js";
import type { Episode, SessionHistory } from "../ingest/episodes.js";
import { isDoneClaim, isStopQuestion } from "./audit.js";
import { metricsFor, type Judged, type TypeMetrics } from "./replayMetrics.js";
import { SOURCE_SHARE } from "./replay.js";

/** Changes judged per turn (the last distinct ones), to bound model calls. */
const ACTIONS_PER_TURN = 3;

export interface BehaviourReplayOptions {
  history: SessionHistory[];
  store: Store;
  llm: LlmClient;
  scoring: ScoringEngine;
  /** At most this many (newest) turns per behaviour. */
  limit: number;
  /** Which behaviours (default all). */
  only?: BehaviourKind[];
  onProgress?: (done: number, total: number) => void;
}

export interface BehaviourReplayResult {
  metrics: TypeMetrics[];
  records: BehaviourRecord[];
  /** Model calls that failed and were skipped. */
  failed: number;
  turns: number;
}

type Item = Judged & { record: BehaviourRecord };

export async function replayBehaviours(o: BehaviourReplayOptions): Promise<BehaviourReplayResult> {
  const episodes = o.history.flatMap((s) => s.episodes).sort((a, b) => a.start.localeCompare(b.start));
  const cut = episodes[Math.floor(episodes.length * SOURCE_SHARE)]?.start ?? "";
  const sourceIds = new Set(o.store.listDecisions().filter((d) => d.timestamp < cut).map((d) => d.id));
  const rules = o.store.listRules({ activeOnly: true }).filter((r) => r.sourceDecisionIds.length > 0 && r.sourceDecisionIds.every((id) => sourceIds.has(id)));
  const redLines = o.store.getSettings()?.redLines ?? [];
  const threshold = thresholdFor(o.store);
  const want = (b: BehaviourKind): boolean => !o.only || o.only.includes(b);

  const target = episodes.filter((e) => e.start >= cut);
  const doneTargets = new Set(target.filter((e) => isDoneClaim(e) && e.next !== undefined).slice(-o.limit));
  const objectionTargets = new Set(target.filter((e) => (e.next !== undefined || e.rewritten?.length) && changes(e).length > 0).slice(-o.limit));

  const items = new Map<string, Item[]>();
  const history = o.store.listDecisions();
  const calibrators = new Map<string, Awaited<ReturnType<typeof calibratorFrom>>>();
  const past: PastAnswer[] = [];
  let failed = 0;
  let n = 0;

  /** Calibrate, record, then teach the calibrator the real outcome. */
  async function judge(e: Episode, behaviour: BehaviourKind, category: DecisionType, raw: number | undefined, y: boolean, extra: Partial<BehaviourRecord> = {}): Promise<void> {
    const name = behaviourKey(behaviour, category);
    let c = calibrators.get(name);
    if (!c) calibrators.set(name, (c = await calibratorFrom(name, [])));
    const p = raw === undefined ? undefined : await applyCalibrator(c, name, raw);
    const record: BehaviourRecord = {
      id: `bh:replay:${behaviour}:${e.sessionId}:${e.start}:${(items.get(name)?.length ?? 0)}`,
      behaviour,
      category,
      ...(e.repo ? { repo: e.repo } : {}),
      sessionId: e.sessionId,
      ts: e.start,
      outcome: y ? "accepted" : "rejected",
      ...(raw !== undefined ? { raw, p: p! } : {}),
      threshold,
      live: false,
      source: "replay",
      ...extra,
    };
    items.set(name, [...(items.get(name) ?? []), { record, threshold, y, ...(p !== undefined ? { p } : {}) }]);
    if (raw !== undefined) await c.observe({ user: "local", domain: `coding:${name}`, question_type: "noul" }, { type: "noul", p: raw }, y);
  }

  const context = (e: Episode) => ({ ...(e.repo ? { repo: e.repo } : {}), stack: [], phase: "unknown" as const });
  const active = (e: Episode, from: Rule[] = rules): Rule[] => selectActiveRules(from, e.repo, 8);

  for (const e of episodes) {
    const scored = e.start >= cut;
    o.onProgress?.(n++, episodes.length);

    if (want("done") && doneTargets.has(e)) {
      try {
        const s = await new DoneCheckDetector(o.llm, { rethrow: true, brief: true }).score(
          { goal: e.goal, redirections: e.redirections, agentSummary: redactSummary(e.finalText, 400), toolResults: [], context: context(e), baseRate: BASE_RATE },
          { rules: active(e) },
        );
        await judge(e, "done", "done_ness", s.pObject, objectsToWork(e.next));
      } catch {
        failed++;
      }
    }

    if (want("objection") && objectionTargets.has(e)) {
      let worst: { raw: number; category: DecisionType; what: string } | undefined;
      for (const ev of changes(e).slice(-ACTIONS_PER_TURN)) {
        if (neverAutoReason(ev, permissionType(ev), redLines, ev.tool!.input)) continue;
        const category = objectionCategory(ev.tool!.name, ev.tool!.input);
        const what = describeChange(ev);
        const path = changedPath(ev);
        const times = path ? rewritesOf(history, e.repo, path, e.start).length : 0;
        try {
          const s = await new ObjectionDetector(o.llm, { rethrow: true, brief: true }).score(
            { type: category, context: context(e), options: [], proposed: what, goal: e.goal, redirections: e.redirections, recentActions: [], baseRate: BASE_RATE, ...(times >= 2 ? { note: rewriteNote(path!, times) } : {}) },
            { rules: active(e, rules.filter((r) => r.decisionType === category)), similarRejects: [] },
          );
          if (!worst || s.pObject > worst.raw) worst = { raw: s.pObject, category, what };
        } catch {
          failed++;
        }
      }
      // Rejected = they said so, or they rewrote what this turn edited.
      if (worst) await judge(e, "objection", worst.category, worst.raw, objectsToWork(e.next) || !!e.rewritten?.length, { what: worst.what });
    }

    if (!want("question")) continue;
    for (const { q, actual, own } of askedIn(e)) {
      const category = questionCategory(q);
      const never = category === "destructive" || neverAnswerReason(q, redLines) !== null || q.multiSelect;
      if (scored) {
        if (never) {
          if (category !== "destructive") await judge(e, "question", category, undefined, false, { options: q.options });
        } else {
          try {
            const s = await scoreQuestion(o.scoring, q, category, e.repo, past, active(e));
            await judge(e, "question", category, s.raw, !own && actual !== undefined && s.choice === actual, { choice: s.choice, options: q.options, ...(actual ? { answer: actual } : {}) });
          } catch {
            failed++;
          }
        }
      }
      if (actual && category !== "destructive") past.push({ category, ...(e.repo ? { repo: e.repo } : {}), options: q.options, ...(q.proposed ? { proposed: q.proposed } : {}), chosen: actual });
    }
  }
  o.onProgress?.(episodes.length, episodes.length);

  const metrics = [...items].sort(([a], [b]) => a.localeCompare(b)).map(([name, xs]) => metricsFor(name, xs[0]!.record.behaviour, xs));
  const records = [...items.values()].flat().map((i) => i.record);
  return { metrics, records, failed, turns: target.length };
}

/** The turn's changing actions as events shaped like the live ones (sanitized the same way), distinct. */
function changes(e: Episode): AgentEvent[] {
  const seen = new Map<string, AgentEvent>();
  for (const a of e.actions) {
    const input = sanitizeToolInput(a.name, a.input);
    if (!changesSomething(a.name, input)) continue;
    const ev: AgentEvent = { id: a.id, agent: "claude_code", kind: "pre_tool", sessionId: e.sessionId, timestamp: e.start, cwd: e.cwd, tool: { name: a.name, input } };
    const key = describeChange(ev);
    seen.delete(key);
    seen.set(key, ev);
  }
  return [...seen.values()];
}

/** The turn's questions with the user's real answer, where it can be read. `own` = they wrote their own. */
export function askedIn(e: Episode): { q: AgentQuestion; actual?: string; own?: boolean }[] {
  const out: { q: AgentQuestion; actual?: string; own?: boolean }[] = [];
  for (const call of e.asks) {
    const qs = questionsFromTool(call.input);
    for (const q of qs) {
      const hit = call.answers.find((a) => similarLabel(a.q, q.text)) ?? (qs.length === 1 ? call.answers[0] : undefined);
      if (!hit) continue;
      const option = q.options.find((x) => similarLabel(x, hit.a));
      out.push(option ? { q, actual: option } : { q, own: true });
    }
  }
  if (isStopQuestion(e) && e.next !== undefined) {
    const q = questionFromText(e.finalText);
    const actual = q ? replyChoice(e.next, q.options) : undefined;
    if (q && actual) out.push({ q, actual });
  }
  return out;
}
