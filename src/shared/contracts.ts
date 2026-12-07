/**
 * Interfaces between engine components. Track A implements these; Tracks B and C
 * call them. Do not change signatures without asking the owner.
 */

import type {
  AgentEvent,
  Decision,
  DecisionType,
  DriftEvent,
  HookAction,
  Prediction,
  Rule,
  Task,
  UserSettings,
  AutonomySetting,
} from "./schema.js";

/** [1] Is this event a real decision? Runs on every event, must be <50ms, no LLM calls. */
export interface DecisionDetector {
  detect(event: AgentEvent): Omit<Decision, "id" | "userId" | "outcome"> | null;
}

/** [2] Relevant rules and similar past decisions. */
export interface Evidence {
  rules: Rule[];
  similar: Decision[];
}
export interface Retriever {
  retrieve(decision: Pick<Decision, "type" | "context" | "options" | "proposed">, k?: number): Promise<Evidence>;
}

/** [3] What would the user choose? Returns raw (uncalibrated) confidence. */
export interface Predictor {
  predict(
    decision: Pick<Decision, "type" | "context" | "options" | "proposed">,
    evidence: Evidence,
  ): Promise<Omit<Prediction, "confidence">>;
}

/** [4] Raw confidence → calibrated probability, per decision type. */
export interface Calibrator {
  calibrate(type: DecisionType, rawConfidence: number): number;
  refit(): void;
}

/** [5] Prediction → what to do. Pure function of its inputs; no I/O. */
export interface PolicyGate {
  decide(input: {
    decision: Omit<Decision, "id" | "userId" | "outcome">;
    prediction: Prediction;
    settings: UserSettings;
    autonomy: AutonomySetting;
    irreversible: boolean;
  }): HookAction;
}

/** [6] Is the run still on course? Called every N tool calls. */
export interface DriftMonitor {
  check(task: Task, recentEvents: AgentEvent[]): Promise<DriftEvent | null>;
}

/** [7] Keep intent alive across compaction and new sessions. */
export interface ContextKeeper {
  snapshot(sessionId: string): Promise<void>; // on pre_compact
  render(sessionId: string, repo?: string): Promise<string>; // text to inject on session_start
}

/** [8] Learn from what happened. */
export interface Learner {
  observe(event: AgentEvent): Promise<void>;
  resolve(decisionId: string, chosen: string, signal: Decision["signal"]): Promise<void>;
  nightly(): Promise<void>; // re-extract rules, refit calibration, decay stale rules, check outcomes
}
