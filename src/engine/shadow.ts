/**
 * Shadow logging: for every pre_tool and stop, record P(object) from the existing detectors, the
 * structured features, and later the user's next-message label (accept / reject / noise).
 *
 * Stored as a Decision (chosenBy "model_shadow", id "shadow:<eventId>") through Track B's store:
 *  - prediction.choice = "reject" | "accept" (P >= 0.5), rawConfidence/confidence = P(object)
 *  - options = structured features as "key=value" tags (no free text)
 *  - proposed = redacted action description (same form the extractor stores)
 *  - chosen = the label once the next message arrives; signal = accept | correction
 *
 * PRIVACY: no raw prompt, agent text, tool output or code is stored. The agent's last message is
 * only handed (redacted + truncated by the detector) to the model in memory.
 */
import type { AgentEvent, Decision, DecisionType, Rule } from "../shared/schema.js";
import type { Store } from "../daemon/store.js";
import { YES, classify, describeUse, isCorrection, redactSummary } from "../ingest/decisions.js";
import type { LlmClient } from "./llm.js";
import { ObjectionDetector, selectRules } from "./objection.js";
import { DoneCheckDetector, selectActiveRules } from "./doneCheck.js";
import { splitGoal, taskIdFor } from "./taskGoal.js";

export type ShadowLabel = "accept" | "reject" | "noise";

export const BASE_RATE = 0.06;
export const shadowId = (eventId: string): string => `shadow:${eventId}`;
const isShadow = (d: Decision): boolean => d.id.startsWith("shadow:");

/** Label for the user's next message after the agent acted/stopped. Pure; text is not retained. */
export function labelNextMessage(text: unknown): ShadowLabel {
  if (typeof text !== "string" || !text.trim()) return "noise";
  if (isCorrection(text)) return "reject";
  // "ok now also build X" is a new instruction, not a verdict: only short acknowledgements count.
  if (YES.test(text) && text.trim().split(/\s+/).length <= 6) return "accept";
  return "noise"; // a new instruction or something we can't read as a verdict
}

export interface ShadowFeatures {
  redLine?: string;
  stopHookActive?: boolean;
  blocked?: boolean;
  /** Stop where the agent's last message was a question, not a done claim. */
  isAsk?: boolean;
  activeRules: number;
  hasGoal: boolean;
}

function tags(event: AgentEvent, f: ShadowFeatures, scored: boolean, source: string): string[] {
  const t = [`kind=${event.kind}`, `rules=${f.activeRules}`, `goal=${f.hasGoal ? 1 : 0}`, `scored=${scored ? 1 : 0}`, `via=${source}`];
  if (event.tool) {
    t.push(`tool=${event.tool.name.slice(0, 40)}`);
    t.push(`readonly=${/^(Read|Glob|Grep|LS)$/.test(event.tool.name) ? 1 : 0}`);
  }
  t.push(`red_line=${f.redLine ?? "none"}`);
  if (f.stopHookActive !== undefined) t.push(`stop_hook_active=${f.stopHookActive ? 1 : 0}`);
  if (f.blocked !== undefined) t.push(`blocked=${f.blocked ? 1 : 0}`);
  if (f.isAsk) t.push("ask=1");
  return t;
}

function describe(event: AgentEvent): string | undefined {
  if (event.kind !== "pre_tool" || !event.tool) return undefined;
  return describeUse({ id: event.id, name: event.tool.name, input: event.tool.input });
}

/** Writes the record (unscored) synchronously so the label step always has something to resolve. */
export function recordShadow(store: Store, event: AgentEvent, f: ShadowFeatures): Decision {
  const proposed = describe(event);
  const type: DecisionType = event.kind === "stop" ? "done_ness" : classify(proposed);
  const d: Decision = {
    id: shadowId(event.id),
    userId: "local",
    timestamp: event.timestamp,
    source: "live",
    agent: event.agent,
    taskId: taskIdFor(event.sessionId),
    type,
    context: { ...(event.repo ? { repo: event.repo } : {}), stack: [], phase: "unknown" },
    options: tags(event, f, false, "none"),
    ...(proposed ? { proposed } : {}),
    chosenBy: "model_shadow",
    outcome: { status: "pending" },
  };
  if (f.redLine) {
    d.prediction = { choice: "reject", rawConfidence: 1, confidence: 1, ruleIds: [], rationale: `red line: ${f.redLine}` };
  }
  store.upsertDecision(d);
  return d;
}

export interface ScoreDeps {
  store: Store;
  llm: LlmClient;
}

export interface ShadowScore {
  pObject: number;
  ruleIds: string[];
}

/** What the model is shown, when it should differ from the stored record (never stored). */
export interface ScoreOverride {
  proposed?: string;
  rules?: Rule[];
  note?: string;
}

/** Scores the recorded event with the existing detector and writes P(object). Never throws. */
export async function scoreShadow(
  deps: ScoreDeps,
  event: AgentEvent,
  f: ShadowFeatures,
  agentSummary?: string,
  over: ScoreOverride = {},
): Promise<ShadowScore | undefined> {
  try {
    const { store, llm } = deps;
    if (f.redLine) return undefined; // already scored 1 by the red line; no LLM
    const record = store.getDecision(shadowId(event.id));
    if (!record) return undefined;
    const task = store.getTask(taskIdFor(event.sessionId));
    const { goal, redirections } = splitGoal(task?.goal ?? "");
    const rules: Rule[] = store.listRules({ activeOnly: true });
    let pObject: number;
    let ruleIds: string[];
    let rationale: string | undefined;
    if (event.kind === "stop") {
      const s = await new DoneCheckDetector(llm, { rethrow: true, brief: true }).score(
        {
          goal: goal || "unknown goal",
          redirections,
          agentSummary: agentSummary ?? "",
          toolResults: [],
          context: record.context,
          baseRate: BASE_RATE,
        },
        { rules: selectActiveRules(rules, event.repo, 8) },
      );
      ({ pObject, ruleIds } = s);
      rationale = s.objection;
    } else {
      const s = await new ObjectionDetector(llm, { rethrow: true, brief: true }).score(
        {
          type: record.type,
          context: record.context,
          options: [],
          ...(over.proposed ?? record.proposed ? { proposed: over.proposed ?? record.proposed } : {}),
          goal: goal || "unknown goal",
          redirections,
          recentActions: [],
          ...(over.note ? { note: over.note } : {}),
          baseRate: BASE_RATE,
        },
        { rules: over.rules ?? selectRules(record, rules), similarRejects: [] },
      );
      ({ pObject, ruleIds } = s);
      rationale = s.rationale;
    }
    // Re-read: a label may have landed while the model was thinking.
    const latest = store.getDecision(record.id) ?? record;
    const next: Decision = {
      ...latest,
      options: [
        ...tags(event, f, true, event.kind === "stop" ? "done_check" : "objection"),
        ...latest.options.filter((o) => o.startsWith("dist=")),
      ],
      prediction: {
        choice: pObject >= 0.5 ? "reject" : "accept",
        rawConfidence: pObject,
        confidence: pObject,
        ruleIds,
        ...(rationale ? { rationale: redactSummary(rationale, 160) } : {}),
      },
    };
    if (next.chosen === "accept" || next.chosen === "reject") next.correct = next.prediction!.choice === next.chosen;
    store.upsertDecision(next);
    return { pObject, ruleIds };
  } catch {
    return undefined; // shadow scoring is best-effort
  }
}

/**
 * The user's next message arrived: label this session's unresolved shadow records. `dist` (0 = the
 * last record before the message) is added so analysis can restrict to the nearest ones; a label
 * on a record far from the message is weak evidence.
 */
export function labelSession(store: Store, sessionId: string, rawNextMessage: unknown): number {
  const label = labelNextMessage(rawNextMessage);
  const open = store
    .listDecisions({ taskId: taskIdFor(sessionId) })
    .filter((d) => isShadow(d) && d.chosen === undefined);
  open.forEach((d, i) => {
    const next: Decision = {
      ...d,
      chosen: label,
      options: [...d.options, `dist=${open.length - 1 - i}`],
      ...(label === "accept" ? { signal: "accept" as const } : label === "reject" ? { signal: "correction" as const } : {}),
      outcome:
        label === "noise"
          ? { status: "pending" }
          : { status: label === "reject" ? "reverted" : "kept", checkedAt: new Date().toISOString() },
    };
    if (label !== "noise" && d.prediction) next.correct = d.prediction.choice === label;
    store.upsertDecision(next);
  });
  return open.length;
}
