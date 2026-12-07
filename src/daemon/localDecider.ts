/**
 * Local decisions for the individual version: a DogfoodClient that runs inside the daemon.
 *
 * decide:  refusal check -> local scoring engine -> per-user calibration -> dial threshold.
 * report:  the outcome becomes a truth value, the calibrator learns from it, and one point is
 *          appended to the daemon store's calibration_points so a restart rebuilds the same state.
 *
 * Nothing leaves the machine and no API key is involved. Any engine failure throws, and the
 * caller (Dogfood) fails open: the prompt is shown as usual and its circuit breaker pauses calls
 * to a dead model server.
 */
import { randomInt } from "node:crypto";
import type { CalibrationKey, DecideRequest, DecideResponse, DialLevel, RawScore, ReportOutcomeRequest, ReportOutcomeResponse } from "../shared/decision.js";
import { DIAL_THRESHOLDS } from "../shared/decision.js";
import type { AgentName, CalibrationPoint, DecisionType } from "../shared/schema.js";
import { HierarchicalCalibrator } from "../core/calibration/index.js";
import { checkRefusal } from "../core/engine/refusal.js";
import { buildWhy, chosenLabel } from "../core/engine/why.js";
import { validateQuestions } from "../core/engine/schema.js";
import { classify } from "../ingest/decisions.js";
import { NEVER_AUTO, SELF_APPROVING_MODES } from "./autoAnswer.js";
import { actionKey, type ActionPrior } from "./actionPrior.js";
import type { Store } from "./store.js";
import { P_MAX, type ScoringEngine } from "./localScoring.js";
import type { DogfoodClient } from "./dogfood.js";

const MAX_REMEMBERED = 500;
type AgentPoint = CalibrationPoint & { agent?: AgentName };
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Time-ordered 26-char id (10 chars of ms timestamp + 16 random chars). */
export function ulid(ms: number = Date.now()): string {
  let t = "";
  for (let i = 0, x = ms; i < 10; i++, x = Math.floor(x / 32)) t = CROCKFORD[x % 32]! + t;
  let r = "";
  for (let i = 0; i < 16; i++) r += CROCKFORD[randomInt(32)]!;
  return t + r;
}

export interface LocalDeciderOptions {
  engine: ScoringEngine;
  store: Pick<Store, "insertCalibrationPoint" | "listCalibrationPoints">;
  /** Verified rule texts that apply to this decision type (already scoped by the caller). */
  rules?: (type: DecisionType) => string[];
  dial?: () => DialLevel;
  now?: () => Date;
  calibrator?: HierarchicalCalibrator;
  /** The user's own history per action; blended into every yes/no score (never for destructive types). */
  prior?: ActionPrior;
  /** Calibration is kept per agent. Default Claude Code. */
  agent?: AgentName;
}

interface Remembered {
  raw: Record<string, RawScore>;
  type: DecisionType;
  /** Prior key of the action, when it has one. */
  key: string | null;
  /** The daemon answered for the user, or a self-approving mode did: an "accepted" outcome is not the user's own yes. */
  notUserYes: boolean;
}

export const LOCAL_KEY: CalibrationKey = { user: "local", domain: "coding", question_type: "noul" };

/** The decision type of a request, from the redacted state the dogfood features produce. */
export function typeOfState(state: Record<string, unknown>): DecisionType {
  const tool = typeof state.tool === "string" ? state.tool : "";
  const cmd = typeof state.command === "string" ? state.command : "";
  return classify(`${tool}: ${cmd}`);
}

/** `held`: whatever the probability says, there is no basis to act on this action (ActionPrior.mayAct). */
export type LocalDecideResponse = DecideResponse & { held?: boolean };

export class LocalDecider implements DogfoodClient {
  readonly calibrator: HierarchicalCalibrator;
  private readonly remembered = new Map<string, Remembered>();
  private readonly now: () => Date;
  /** Resolves when the startup replay of calibration_points has finished. */
  readonly ready: Promise<void>;

  constructor(private readonly o: LocalDeciderOptions) {
    this.now = o.now ?? (() => new Date());
    this.calibrator = o.calibrator ?? new HierarchicalCalibrator({ now: this.now });
    this.ready = this.rebuild();
  }

  /** Rebuilds calibration by replaying stored points in time order. Never refits on a timer. */
  private async rebuild(): Promise<void> {
    const agent = this.o.agent ?? "claude_code";
    const pts = (this.o.store.listCalibrationPoints() as AgentPoint[]).filter((p) => (p.agent ?? "claude_code") === agent);
    const ordered = pts.map((p, i) => ({ p, i })).sort((a, b) => a.p.timestamp.localeCompare(b.p.timestamp) || a.i - b.i);
    for (const { p } of ordered) await this.calibrator.observe(LOCAL_KEY, { type: "noul", p: p.rawConfidence }, p.correct);
    await this.calibrator.refitPriors();
  }

  /** Fits the pooled map on every label seen so far (after a warm-up; also done at each start). */
  async refit(): Promise<void> {
    await this.ready;
    await this.calibrator.refitPriors();
  }

  async decide(req: DecideRequest, opts?: { timeoutMs?: number }): Promise<LocalDecideResponse> {
    const started = Date.now();
    await this.ready;
    validateQuestions(req.questions);
    const base = { domain: req.domain, state: req.state, ...(req.context ? { context: req.context } : {}), questions: req.questions };
    checkRefusal({ ...base, userState: null }); // before any model call
    const type = typeOfState(req.state);
    const rules = this.o.rules?.(type) ?? [];
    const userState = rules.length
      ? {
          user: req.user,
          domain: req.domain,
          preferences: rules.map((text) => ({ text, support: 3, contradictions: 0, verified: true })),
          recent_decision_ids: [],
          stated_goals: [],
          updated_at: this.now().toISOString(),
        }
      : null;

    const scoring = this.o.engine.score({ ...base, userState });
    let timer: NodeJS.Timeout | undefined;
    const modelRaw = opts?.timeoutMs
      ? await Promise.race([
          scoring,
          new Promise<never>((_, rej) => {
            timer = setTimeout(() => rej(new Error("local engine timed out")), opts.timeoutMs);
          }),
        ]).finally(() => clearTimeout(timer))
      : await scoring;

    // Pull each yes/no score toward what the user did for this action before. Destructive types are
    // never blended, and red lines never reach this point as anything but a decision to ask.
    const key = this.o.prior && !NEVER_AUTO.has(type) ? actionKey(req.state.tool, req.state.command) : null;
    const raw: Record<string, RawScore> = {};
    for (const [name, r] of Object.entries(modelRaw)) raw[name] = key && r.type === "noul" ? { type: "noul", p: this.o.prior!.blend(key, r.p) } : r;

    const answers: DecideResponse["answers"] = {};
    let conf = 1;
    let own = 1;
    for (const [name, r] of Object.entries(raw)) {
      const { answer } = await this.calibrator.calibrate({ ...LOCAL_KEY, question_type: r.type }, r);
      // A fitted map can say 1.0; nothing is ever certain.
      if (r.type === "noul") (answer as { value: number }).value = Math.min(P_MAX, (answer as { value: number }).value);
      answers[name] = answer;
      conf = Math.min(conf, "confidence" in answer ? answer.confidence : answer.value);
      if (r.type === "noul") own = Math.min(own, r.p);
    }

    const threshold = DIAL_THRESHOLDS[this.o.dial?.() ?? "medium"];
    const held = !!this.o.prior && !this.o.prior.mayAct(key, own, threshold);
    const shadow = req.shadow === true;
    const urgent = req.state.urgent === true;
    const action: DecideResponse["action"] = shadow ? "ask" : conf >= threshold && !held ? "act" : urgent ? "interrupt" : "ask";

    const id = `dec_local_${ulid(this.now().getTime())}`;
    const mode = typeof req.state.permission_mode === "string" ? req.state.permission_mode : "";
    this.remembered.set(id, { raw, type, key, notUserYes: action === "act" || SELF_APPROVING_MODES.has(mode) });
    if (this.remembered.size > MAX_REMEMBERED) this.remembered.delete(this.remembered.keys().next().value as string);

    const version = this.o.engine.version;
    return {
      decision_id: id,
      answers,
      action,
      threshold,
      why: buildWhy(req.domain, rules.slice(0, 3), chosenLabel(req.questions, raw)),
      latency_ms: Date.now() - started,
      engine_version: version.startsWith("local:") ? version : `local:${version}`,
      shadow,
      ...(held ? { held: true } : {}),
    };
  }

  async reportOutcome(req: ReportOutcomeRequest): Promise<ReportOutcomeResponse> {
    await this.ready;
    const m = this.remembered.get(req.decision_id);
    if (!m) throw new Error("unknown local decision");
    const outcome_id = `out_local_${ulid(this.now().getTime())}`;
    let applied = false;
    for (const [name, raw] of Object.entries(m.raw)) {
      if (raw.type !== "noul") continue; // only yes/no outcomes are persisted locally
      const f = req.finals?.[name];
      const truth = typeof f === "boolean" ? f : req.outcome === "accepted" ? true : req.outcome === "rejected" || req.outcome === "undone" ? false : null;
      if (truth === null) continue;
      await this.calibrator.observe(LOCAL_KEY, raw, truth);
      if (!(truth && m.notUserYes)) this.o.prior?.observe(m.key, truth);
      const point: AgentPoint = { decisionType: m.type, rawConfidence: raw.p, correct: truth, timestamp: this.now().toISOString(), ...(this.o.agent && this.o.agent !== "claude_code" ? { agent: this.o.agent } : {}) };
      this.o.store.insertCalibrationPoint(point);
      applied = true;
    }
    this.remembered.delete(req.decision_id);
    return { ok: true, outcome_id, applied };
  }
}
