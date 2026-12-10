/**
 * [5] Policy gate with deterministic escalation rules. Pure apart from the per-session
 * cooldown counter held on the instance.
 *
 * CREDENTIAL RED LINE: `decision.proposed` has file names redacted to "[file]", so file-based
 * credential access (e.g. reading ~/.ssh/id_rsa or .env) is only catchable from the RAW tool
 * input on the AgentEvent. The daemon should call `credentialEscalation(rawAction)` itself
 * before/alongside the gate and escalate on a hit. The gate additionally checks
 * `decision.proposed` (catches keychain commands etc.).
 *
 * No logging here. All HookAction text goes through redactSummary (<=160 chars).
 */
import { createHash } from "node:crypto";
import type { PolicyGate } from "../shared/contracts.js";
import type { Decision, HookAction } from "../shared/schema.js";
import { redactSummary } from "../ingest/decisions.js";
import { matchRedLine } from "./redLines.js";

type GateInput = Parameters<PolicyGate["decide"]>[0];
type DecisionDraft = Omit<Decision, "id" | "userId" | "outcome">;

const MAX = 160;

/** Wrapper over matchRedLine so the daemon can pass RAW tool input. */
export function credentialEscalation(action: {
  tool?: string;
  description?: string;
  input?: Record<string, unknown>;
}): { rule: string } | undefined {
  const m = matchRedLine({ tool: action.tool, description: action.description ?? "", input: action.input });
  return m.matched && m.rule ? { rule: m.rule } : undefined;
}

/**
 * Gate-assigned stable id (sha1 of timestamp|type|proposed). The daemon may replace it with
 * the store id.
 */
function defaultIdFor(d: DecisionDraft): string {
  return createHash("sha1").update(`${d.timestamp}|${d.type}|${d.proposed ?? ""}`).digest("hex");
}

export interface RuleGateOptions {
  /** Decisions for which auto-answer stays paused after a user interrupt/reject. Default 3. */
  cooldownDecisions?: number;
  idFor?: (d: DecisionDraft) => string;
  /** Base policy to delegate to (step 3). Defaults to the minimal built-in policy. */
  fallback?: PolicyGate;
}

/** One instance PER SESSION: the cooldown counter is per-instance state. */
export class RuleGate implements PolicyGate {
  private readonly cooldownDecisions: number;
  private readonly idFor: (d: DecisionDraft) => string;
  private readonly fallback?: PolicyGate;
  private cooldownRemaining = 0;

  constructor(opts: RuleGateOptions = {}) {
    this.cooldownDecisions = opts.cooldownDecisions ?? 3;
    this.idFor = opts.idFor ?? defaultIdFor;
    this.fallback = opts.fallback;
  }

  /** Start/refresh the cooldown after the user interrupted or rejected a permission. */
  observeUserSignal(_signal: "interrupt" | "permission_reject"): void {
    this.cooldownRemaining = this.cooldownDecisions;
  }

  decide(input: GateInput): HookAction {
    const { decision } = input;
    const proposed = decision.proposed ?? "";

    // 1. Credential red line: every autonomy mode (escalating only notifies/holds).
    const cred = matchRedLine({ description: proposed });
    if (cred.matched) {
      return {
        action: "escalate",
        question: redactSummary(
          `Personify: held credential/keychain access (${cred.rule}): ${redactSummary(proposed, 60)}. Ask the user first.`,
          MAX,
        ),
        decisionId: this.idFor(decision),
      };
    }

    // 2a. The decision itself records a user interrupt/reject: never auto-answer over it.
    const chosen = decision.chosen?.trim().toLowerCase();
    if (
      (decision.signal === "correction" || decision.signal === "revert") &&
      (chosen === "interrupted" || chosen === "reject")
    ) {
      this.cooldownRemaining = this.cooldownDecisions;
      return { action: "allow" };
    }

    // 2b. Cooldown: pause auto-answers.
    if (this.cooldownRemaining > 0) {
      this.cooldownRemaining--;
      const base = this.base(input);
      if (base.action === "answer") {
        return {
          action: "escalate",
          question: redactSummary(
            `You recently interrupted/rejected, so auto-answer is paused. Agent proposed ${redactSummary(proposed, 60)}; my guess: ${redactSummary(base.answer, 40)}.`,
            MAX,
          ),
          decisionId: base.decisionId,
        };
      }
      return base;
    }

    return this.base(input);
  }

  /**
   * 3. Base policy. Minimal on purpose; the full Day-2 gate (calibration, per-type autonomy,
   * configured red lines) layers on later via `fallback`.
   */
  private base(input: GateInput): HookAction {
    if (this.fallback) return this.fallback.decide(input);
    const { decision, prediction, settings, autonomy, irreversible } = input;
    if (autonomy.mode === "shadow") return { action: "allow" };
    const decisionId = this.idFor(decision);
    if (autonomy.mode === "auto") {
      // Round so that e.g. 0.9 + 0.05 is exactly 0.95, not 0.9500000000000001.
      const threshold = Math.round(Math.min(0.99, settings.confidenceThreshold + (irreversible ? 0.05 : 0)) * 1e6) / 1e6;
      if (prediction.confidence >= threshold) {
        return { action: "answer", answer: redactSummary(prediction.choice, MAX), decisionId };
      }
    }
    const below = autonomy.mode === "auto" ? " — below threshold" : "";
    return {
      action: "escalate",
      question: redactSummary(
        `Agent proposed ${redactSummary(decision.proposed ?? "", 60)}; my guess: ${redactSummary(prediction.choice, 40)} (confidence ${Math.round(prediction.confidence * 100)}%)${below}`,
        MAX,
      ),
      decisionId,
    };
  }
}
