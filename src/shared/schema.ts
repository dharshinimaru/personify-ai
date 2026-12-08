/**
 * personify — shared schema.
 *
 * EVERY type that crosses a module boundary lives here.
 * Do not modify this file without asking the owner. All three tracks build against it.
 *
 * Privacy rule baked into the types: nothing here holds raw code or raw prompt text.
 * Free-text fields are short, redacted summaries produced by ingest/privacy.
 */

// ─── Agents and events ────────────────────────────────────────────────

export type AgentName = "claude_code" | "cursor" | "codex";

/** Normalized lifecycle events. Each agent's native hook names map onto these. */
export type EventKind =
  | "session_start"
  | "prompt_submit"
  | "pre_tool"
  | "post_tool"
  | "permission_request"
  | "pre_compact"
  | "post_compact"
  | "file_edit"
  | "stop"
  | "session_end"
  | "notification";

export type SessionStartSource = "startup" | "resume" | "clear" | "compact";

/** One hook firing, normalized across agents. Produced by daemon/normalize. */
export interface AgentEvent {
  id: string;
  agent: AgentName;
  kind: EventKind;
  sessionId: string;
  timestamp: string; // ISO 8601
  cwd: string;
  repo?: string; // repo name derived from cwd (local only, never shared)
  transcriptPath?: string;
  source?: SessionStartSource; // session_start only
  tool?: {
    name: string; // e.g. "Bash", "Edit", "AskUserQuestion"
    input: Record<string, unknown>;
  };
  /** post_tool only: the tool call failed (Claude Code PostToolUseFailure). Absent otherwise. */
  toolFailed?: boolean;
  /** post_tool only: the failure was a user interrupt (from is_interrupt). */
  interrupted?: boolean;
  /** Redacted summary of the user prompt (prompt_submit only). Never the raw prompt. */
  promptSummary?: string;
}

// ─── Transcript turns ─────────────────────────────────────────────────

export interface ToolUse {
  id: string;
  name: string;
  input: unknown;
}

/** Deliberately has no `content`: tool output never crosses a module boundary. */
export interface ToolResult {
  toolUseId: string;
  isError: boolean;
  /** Permission decision attached to the line (decision + source only). */
  permission?: { decision: "accept" | "reject"; source: string };
}

/** One parsed transcript record (canonical shape shared by ingest, engine and privacy). */
export interface Turn {
  sessionId: string;
  uuid: string;
  timestamp: string; // ISO 8601
  role: "user" | "assistant";
  text: string; // raw; must be redacted before it leaves the pipeline
  toolUses: ToolUse[];
  toolResults: ToolResult[];
  isHuman: boolean;
  /** Assistant record asks the user something (AskUserQuestion call, or text ending in "?"). */
  isQuestion?: boolean;
  cwd: string;
  repo: string;
}

// ─── Decisions ────────────────────────────────────────────────────────

/** The six core decision types tracked in v0. */
export type DecisionType =
  | "library_choice"
  | "scope" // do more, do less, or stop
  | "file_placement"
  | "ask_or_proceed"
  | "destructive" // delete, overwrite, migrate, force push
  | "done_ness"; // is the task finished

export type DecisionSource = "history" | "quiz" | "live" | "gap_question";

export type Signal = "answer" | "correction" | "edit" | "revert" | "accept";

export type ChosenBy = "user" | "model_auto" | "model_shadow";

export type Phase = "prototype" | "production" | "unknown";

export interface DecisionContext {
  repo?: string;
  stack: string[]; // e.g. ["node", "ts", "postgres"]
  taskType?: "feature" | "bugfix" | "refactor" | "test" | "docs" | "other";
  phase: Phase;
  filesTouched?: number;
}

export interface Prediction {
  choice: string;
  rawConfidence: number; // 0..1, straight from the predictor
  confidence: number; // 0..1, after calibration
  ruleIds: string[]; // rules that drove the prediction
  rationale?: string; // one short sentence
}

export type OutcomeStatus = "kept" | "edited" | "reverted" | "pending";

export interface Outcome {
  status: OutcomeStatus;
  checkedAt?: string; // ISO 8601
}

/** The core unit of the dataset. */
export interface Decision {
  id: string;
  userId: string;
  timestamp: string;
  source: DecisionSource;
  agent?: AgentName;
  taskId?: string;
  type: DecisionType;
  context: DecisionContext;
  /** Short, redacted descriptions, e.g. "in-memory cache", "redis". */
  options: string[];
  proposed?: string; // what the agent wanted
  chosen?: string; // what the user picked (undefined until known)
  chosenBy?: ChosenBy;
  signal?: Signal;
  prediction?: Prediction;
  correct?: boolean; // prediction.choice === chosen, once known
  outcome: Outcome;
}

// ─── Rules (the editable profile) ─────────────────────────────────────

export type RuleScope =
  | { kind: "global" }
  | { kind: "repo"; repo: string }
  | { kind: "phase"; phase: Phase }
  | { kind: "repo_phase"; repo: string; phase: Phase };

export type RuleStrength = "strong" | "repo_specific" | "weak";

export interface Rule {
  id: string;
  text: string; // e.g. "no new dependencies without asking"
  decisionType: DecisionType;
  scope: RuleScope;
  conditions?: string[]; // e.g. ["allowed for well-known libraries"]
  timesSeen: number;
  strength: RuleStrength;
  lastSeen: string; // ISO 8601; used to decay stale rules
  sourceDecisionIds: string[]; // pointers, never copies
  confirmedByUser: boolean;
  active: boolean;
}

// ─── Tasks, drift, red lines ──────────────────────────────────────────

export interface Task {
  id: string;
  sessionId: string;
  agent: AgentName;
  goal: string;
  definitionOfDone: string[];
  outOfScope: string[];
  confirmedByUser: boolean;
  startedAt: string;
  endedAt?: string;
}

export type DriftAction = "redirected" | "escalated" | "flagged";

export interface DriftEvent {
  id: string;
  taskId: string;
  sessionId: string;
  step: number; // tool-call index within the session
  score: number; // 0..1 alignment with the goal; lower = more drift
  summary: string; // what drifted, one sentence
  action: DriftAction;
  userVerdict?: "real_drift" | "false_alarm";
  timestamp: string;
}

export type RedLine =
  | { kind: "action"; action: "delete_files" | "force_push" | "rewrite_history" | "db_migration" | "add_dependency" | "credential_access" }
  | { kind: "path"; glob: string };

// ─── Calibration and autonomy ─────────────────────────────────────────

export interface CalibrationPoint {
  decisionType: DecisionType;
  rawConfidence: number;
  correct: boolean;
  timestamp: string;
}

/** Per decision type: is the model allowed to act, or only shadow? */
export interface AutonomySetting {
  decisionType: DecisionType;
  mode: "shadow" | "auto" | "always_escalate";
  liveAccuracy?: number; // 0..1 over the last N live predictions
  sampleSize: number;
}

export interface UserSettings {
  userId: string;
  /** From gap question 4: below this calibrated confidence, ask instead of acting. */
  confidenceThreshold: number; // default 0.9
  preferAskOverGuess: boolean;
  redLines: RedLine[];
  escalation: { desktop: boolean; slackWebhookUrl?: string };
  shareAnonymousDecisions: boolean; // opt-in, default false
  includedRepos: string[];
}

// ─── Engine output ────────────────────────────────────────────────────

/**
 * What the engine wants to happen, independent of agent.
 * daemon/format turns this into each agent's native hook output.
 */
export type HookAction =
  | { action: "allow" } // let it through, do nothing
  | { action: "deny"; reason: string; allowLoop?: boolean; v3?: boolean } // block a tool call; reason is shown to the agent. allowLoop: a Stop block may repeat (pre-review, max 2)
  | { action: "inject"; context: string; v3?: boolean } // add text to the agent's context
  | { action: "answer"; answer: string; decisionId: string } // answer the agent as the user
  | { action: "escalate"; question: string; decisionId: string; v3?: boolean } // ping the user, let the agent wait
  | { action: "inform"; message: string }; // shown to the USER (not the agent), e.g. the away summary

/** Native output the hook shim prints. Shapes differ per agent; daemon/format produces it. */
export interface NativeHookOutput {
  stdout?: string;
  stderr?: string;
  exitCode: 0 | 2;
}

// ─── Behaviours beyond permission prompts (v1) ────────────────────────

/**
 * done: "you'd say it isn't done" (stop). question: answer the agent's question as the user.
 * objection: stop work the user would reject, before it happens (pre_tool).
 */
export type BehaviourKind = "done" | "question" | "objection";

/**
 * "accepted" = acting would have been (or was) right, "rejected" = wrong, "undone" = Personify acted
 * and the user reversed it, "noise" = the user's reply says nothing about it.
 */
export type BehaviourOutcome = "pending" | "accepted" | "rejected" | "undone" | "noise";

/** One guess in the behaviour log. Free text is redacted and capped; never raw prompts or code. */
export interface BehaviourRecord {
  id: string;
  behaviour: BehaviourKind;
  category: DecisionType;
  repo?: string;
  sessionId: string;
  ts: string;
  outcome: BehaviourOutcome;
  /** Model/prior score before calibration. Absent until scored (or when scoring failed). */
  raw?: number;
  /** Calibrated probability that acting is right. */
  p?: number;
  threshold: number;
  /** true = made while this key was on auto. */
  live: boolean;
  /** true = Personify actually acted (blocked a stop, denied a tool, answered a question). */
  auto?: boolean;
  /** Claude Code permission_mode when it fired. */
  mode?: string;
  source?: "replay";
  /** question: redacted question text and option labels; the predicted option; the user's. */
  question?: string;
  options?: string[];
  choice?: string;
  answer?: string;
  /** Redacted description of the action (objection) or the evidence for an answer. */
  what?: string;
  evidence?: string;
  /** What Personify told the agent when it acted. */
  reason?: string;
  ruleIds?: string[];
}

/** Per category (and repo): may Personify earn the right to act, or is it always the user's call? */
export type TrustLevel = "auto" | "ask" | "always_me";

export interface TrustSetting {
  category: DecisionType;
  /** "" = every repo. */
  repo: string;
  level: TrustLevel;
  source: "user" | "agent_settings" | "permission_mode";
}

/** What the user's next message said about how much the agent should have asked. */
export type MetaFeedback = "more_autonomy" | "less_autonomy";

/** About the turn before a user prompt. Counts and paths only, never content. */
export interface TurnFeedback {
  id: string;
  sessionId: string;
  timestamp: string;
  repo?: string;
  meta?: MetaFeedback;
  /** Files the agent edited in that turn (repo-relative). */
  agentFiles: string[];
  /** Of those, files that changed again before the user's next message. */
  userChanged: string[];
}
