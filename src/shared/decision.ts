/**
 * Shared decision contract: the types the local decider, scoring engine and calibration pass between them.
 *
 * Invariants:
 *  - The engine returns typed answers only. No free-text generation reaches callers except `why`.
 *  - Every decision has an id; every outcome links to one decision_id.
 *  - Callers receive answers and probabilities, never the user's history or profile.
 *  - The outcome store is append-only and keeps raw history for any future learning method.
 */

// ─── Identity and scope ───────────────────────────────────────────────

export type UserId = string; // "usr_…"
export type AgentId = string; // "agt_…"
export type DecisionId = string; // "dec_…"

/** Free-form domain key, e.g. "travel", "coding", "approvals", "payments", "email". */
export type Domain = string;

// ─── Questions ────────────────────────────────────────────────────────

export type QuestionType = "choice" | "noul" | "score";

export interface ChoiceQuestion {
  type: "choice";
  options: string[]; // 2..32 declared options; the engine scores only these
  instructions: string;
}

/** Yes/no probability ("noul"). */
export interface NoulQuestion {
  type: "noul";
  instructions: string;
}

export interface ScoreQuestion {
  type: "score";
  min: number; // e.g. 1
  max: number; // e.g. 5, integer scale
  instructions: string;
}

export type Question = ChoiceQuestion | NoulQuestion | ScoreQuestion;

// ─── POST /v1/decide ──────────────────────────────────────────────────

export const MAX_QUESTIONS_PER_CALL = 16;

export interface DecideRequest {
  user: UserId;
  agent: AgentId;
  domain: Domain;
  /** Caller-supplied situation. Personify never reads OS or account data itself. */
  state: Record<string, unknown>;
  /** Optional history passed by the caller (zero-shot mode). */
  context?: string;
  /** Up to MAX_QUESTIONS_PER_CALL named questions, answered in one pass. */
  questions: Record<string, Question>;
  /** Shadow: predict and log, but the caller must not act on the answer. */
  shadow?: boolean;
}

export interface ChoiceAnswer {
  value: string;
  distribution: Record<string, number>; // calibrated, sums to 1
  confidence: number; // calibrated P(value is what the user picks)
}
export interface NoulAnswer {
  value: number; // calibrated P(yes)
}
export interface ScoreAnswer {
  value: number; // most likely score
  distribution: Record<string, number>; // calibrated over integer scores
  confidence: number;
}
export type Answer = ChoiceAnswer | NoulAnswer | ScoreAnswer;

export type DecideAction = "act" | "ask" | "interrupt";

export interface DecideResponse {
  decision_id: DecisionId;
  answers: Record<string, Answer>;
  /** Applies the user's autonomy dial for this domain. */
  action: DecideAction;
  /** The threshold the dial applied, for transparency to the calling agent. */
  threshold: number;
  /** Short human-readable reason; shown in Nod when the user taps an action. Never contains raw history. */
  why: string;
  latency_ms: number;
  /** Which engine version answered, for staged rollout and eval attribution. */
  engine_version: string;
  shadow: boolean;
}

// ─── POST /v1/report_outcome ──────────────────────────────────────────

export type OutcomeKind = "accepted" | "rejected" | "edited" | "undone" | "returned" | "disputed";
export type OutcomeSignal = "explicit" | "implicit";

export interface ReportOutcomeRequest {
  decision_id: DecisionId;
  outcome: OutcomeKind;
  /** What the user actually ended with, e.g. the chosen option or the final score. */
  final?: string | number;
  /** Optional per-question ground truth when the decision had several questions. */
  finals?: Record<string, string | number | boolean>;
  signal: OutcomeSignal;
  note?: string;
}

export interface ReportOutcomeResponse {
  ok: true;
  outcome_id: string;
  /** True when this outcome updated per-user state or calibration (seconds-scale loop). */
  applied: boolean;
}

// ─── Profile and consent ──────────────────────────────────────────────

export interface Grant {
  user: UserId;
  agent: AgentId;
  domains: Domain[];
  expires_at: string | null; // ISO 8601; null = until revoked
  created_at: string;
  revoked_at: string | null;
}

export interface GrantRequest {
  agent: AgentId;
  domains: Domain[];
  expires_at?: string | null;
  revoke?: boolean;
}

export interface ProfileExport {
  user: UserId;
  exported_at: string;
  grants: Grant[];
  state: UserStateSnapshot[];
  calibration: CalibrationParams[];
  decisions: DecisionRecord[];
  outcomes: OutcomeRecord[];
}

// ─── Autonomy dial ────────────────────────────────────────────────────

/** Per-domain dial. "low" asks more; "high" acts more. The engine maps it to a threshold. */
export type DialLevel = "off" | "low" | "medium" | "high";

export const DIAL_THRESHOLDS: Record<DialLevel, number> = {
  off: Number.POSITIVE_INFINITY, // never act
  low: 0.95,
  medium: 0.9,
  high: 0.8,
};

// ─── Stored records (outcome store: append-only) ──────────────────────

export interface DecisionRecord {
  id: DecisionId;
  user: UserId;
  agent: AgentId;
  domain: Domain;
  ts: string;
  /** Redacted, hashed or generalized state. Raw state is kept only if the user opted in. */
  state_digest: Record<string, unknown>;
  questions: Record<string, Question>;
  raw: Record<string, RawScore>; // engine output before calibration
  answers: Record<string, Answer>; // after calibration
  action: DecideAction;
  threshold: number;
  engine_version: string;
  calibration_version: string;
  shadow: boolean;
  holdout: boolean; // user is in a holdout cohort for this domain (no suggestions shown)
  latency_ms: number;
  cost_usd: number;
}

export interface OutcomeRecord {
  id: string;
  decision_id: DecisionId;
  ts: string;
  outcome: OutcomeKind;
  final?: string | number;
  finals?: Record<string, string | number | boolean>;
  signal: OutcomeSignal;
  note?: string;
}

// ─── Engine, state, calibration interfaces ────────────────────────────

/** Uncalibrated engine output for one question. */
export type RawScore =
  | { type: "choice"; distribution: Record<string, number> }
  | { type: "noul"; p: number }
  | { type: "score"; distribution: Record<string, number> };

export interface EngineInput {
  domain: Domain;
  state: Record<string, unknown>;
  context?: string;
  questions: Record<string, Question>;
  userState: UserStateSnapshot | null;
}

export interface EngineOutput {
  raw: Record<string, RawScore>;
  why: string;
  engine_version: string;
  cost_usd: number;
}

/** Swappable: frontier model at Stage 0, adapters at Stage 1, fine-tuned open-weight model at Stage 2. */
export interface DecisionEngine {
  readonly version: string;
  score(input: EngineInput): Promise<EngineOutput>;
}

export interface UserStateSnapshot {
  user: UserId;
  domain: Domain;
  /** Distilled preferences, e.g. "prefers morning nonstops". Only lessons verified by repeat outcomes. */
  preferences: { text: string; support: number; contradictions: number; verified: boolean }[];
  /** Ids of recent decisions with outcomes, for retrieval. */
  recent_decision_ids: DecisionId[];
  /** Stated goals vs observed behavior. */
  stated_goals: string[];
  updated_at: string;
}

export interface CalibrationKey {
  user: UserId;
  domain: Domain;
  question_type: QuestionType;
}

/** Hierarchical: a pooled prior across similar users, tightened by this user's outcomes. */
export interface CalibrationParams extends CalibrationKey {
  version: string;
  n_outcomes: number;
  /** Monotone map knots (raw → calibrated), fit on pooled prior + user data with shrinkage. */
  knots: { raw: number; calibrated: number }[];
  ece: number | null;
  brier: number | null;
  updated_at: string;
}

export interface Calibrator {
  calibrate(key: CalibrationKey, raw: RawScore): Promise<{ answer: Answer; version: string }>;
  /** Seconds-scale update after each outcome. */
  observe(key: CalibrationKey, raw: RawScore, truth: string | number | boolean): Promise<void>;
  /** Weekly refit of pooled priors. */
  refitPriors(): Promise<void>;
}

// ─── User-scoped endpoints for the Nod web app (/v1/me/*) ─────────────
// Authenticated with a user key (hashed at rest, separate from agent keys).
// These responses never contain probabilities, thresholds or calibration.

/** GET /v1/me/asks?since=ISO — decisions with action "ask" awaiting the user. */
export interface MeAsk {
  decision_id: DecisionId;
  ts: string;
  agent: { id: AgentId; name: string };
  domain: Domain;
  /** One-line description of what the agent wants to do, from the caller's state. */
  summary: string;
  /** For each question: its name, type, and options (choice) — never the scores. */
  questions: { name: string; type: QuestionType; options?: string[]; instructions: string }[];
  why: string;
}
export interface MeAsksResponse {
  asks: MeAsk[];
  /** Decisions the agents acted on without asking in the same window. */
  handled_count: number;
}

/** GET /v1/me/dials, PUT /v1/me/dials (body: MeDialsUpdate). */
export interface MeDialsResponse {
  dials: { domain: Domain; level: DialLevel }[];
}
export interface MeDialsUpdate {
  domain: Domain;
  level: DialLevel;
}

/** GET /v1/me/trust — the trust meter. */
export interface MeTrustResponse {
  today: { acted: number; asked: number };
  /** Most recent week last. */
  weeks: { week_start: string; acted: number; asked: number }[];
}

/** GET /v1/me/grants, POST /v1/me/grants (body: GrantRequest with revoke: true to revoke). */
export interface MeGrantsResponse {
  grants: (Grant & { agent_name: string })[];
}

/** Swipe chips Nod offers on "Not like that"; sent as report_outcome.note. */
export const NOD_CHIPS = ["cheaper", "later", "nonstop", "other"] as const;
