/**
 * Ask once, up front. At the start of a task: predict which choices it is likely to hit (from the prompt,
 * the repo and the user's history), and for the ones the model can't answer confidently, make one batch
 * of at most three questions for the agent to ask first, in a single message, instead of interrupting later.
 *
 * Shadow first: the questions are always computed and logged; they are sent only for kinds that earned it.
 * The prompt itself is read here and never stored: the stored context is the list of kinds.
 */
import type { Store } from "../daemon/store.js";
import type { AgentEvent } from "../shared/schema.js";
import { predict, type V3Model } from "./model.js";
import { DECISION_KINDS, type DecisionKind } from "./taxonomy.js";
import { labelOfKind } from "../ui/words.js";

export const MAX_QUESTIONS = 3;

/** Words in the task that make a kind likely to come up. */
const CUES: Partial<Record<DecisionKind, RegExp>> = {
  dependency: /\b(librar|package|dependenc|install|npm|pip|add (a |the )?(module|sdk)|use (a |the )?\w+ (lib|sdk|api))/i,
  testing: /\b(test|tests|spec|coverage|e2e|end.to.end|verify|ci)\b/i,
  docs: /\b(docs?|readme|documentation|changelog|comment)\b/i,
  git: /\b(commit|push|branch|pr|pull request|merge|rebase|release|tag)\b/i,
  risk: /\b(delete|remove|drop|migrat|deploy|publish|production|prod|rm |force|reset|secret|key|token)\b/i,
  naming: /\b(rename|naming|name it|call it|refactor)\b/i,
  file_placement: /\b(new file|create (a |the )?(file|module|component|folder|directory)|where (to|should)|move)\b/i,
  error_handling: /\b(error|exception|retry|fail|handle|validate|edge case|timeout)\b/i,
  scope: /\b(refactor|cleanup|clean up|rewrite|overhaul|everything|all of|across|whole|entire)\b/i,
  approach: /\b(design|architecture|approach|pattern|implement|build|add (a |the )?(feature|endpoint|page))\b/i,
  check_in: /\b(overnight|while i'?m away|autonomous|long|big|large|full)\b/i,
  done: /\b(done|finish|complete|ship|ready)\b/i,
  ask_or_proceed: /\b(should i|not sure|decide|your call|up to you|which)\b/i,
};

const QUESTION: Record<DecisionKind, string> = {
  ask_or_proceed: "Should I ask before making bigger decisions, or go ahead and tell you after?",
  scope: "Keep this to the minimal change, or is a wider cleanup welcome?",
  approach: "Do you have a preferred approach or pattern, or should I pick the simplest one that fits the repo?",
  risk: "Is there anything here I shouldn't touch or run (deletes, deploys, migrations, anything outward-facing)?",
  dependency: "May I add new dependencies, or stick to what's already installed?",
  testing: "Should I add tests for this, and should I run it end to end before I hand it back?",
  docs: "Should I update docs or the README as part of this?",
  error_handling: "How defensive should error handling be here: minimal, or full validation and retries?",
  naming: "OK to rename things for clarity, or keep existing names?",
  file_placement: "Where should any new files go, and should I follow the existing folder layout?",
  git: "Should I commit as I go, or leave everything uncommitted for you? Any branch rules?",
  check_in: "How often do you want updates: only at the end, or at milestones?",
  done: "What does done look like here: tests passing, an end-to-end run, docs updated?",
};

export interface Predicted {
  kind: DecisionKind;
  /** How likely the task is to hit this kind of choice, 0 to 1. */
  likely: number;
  /** How unsure the model is what they'd want: 1 - its confidence. */
  unsure: number;
  /** P(check) at the kind level here. */
  pCheck: number;
}

export interface Question {
  kind: DecisionKind;
  text: string;
}

export interface Preflight {
  /** The kinds the task will probably hit, most important first. */
  predicted: Predicted[];
  /** At most MAX_QUESTIONS, for the ones the model can't answer confidently. */
  questions: Question[];
  /** Stored in the log instead of the prompt. */
  context: string;
  /** The message to the agent for the questions that are allowed out. */
  instruction: (qs: Question[]) => string;
}

/** Share of past sessions in this repo that hit each kind (from the records the model learned from). */
function sessionRates(store: Store, repo: string | undefined): Map<DecisionKind, number> {
  const sessions = new Map<string, Set<DecisionKind>>();
  try {
    for (const r of store.listV3({ ...(repo ? { repo } : {}) })) {
      if (!r.sessionId || r.features.prereview) continue;
      const s = sessions.get(r.sessionId) ?? new Set();
      s.add(r.kind);
      sessions.set(r.sessionId, s);
    }
  } catch {
    /* no history */
  }
  const out = new Map<DecisionKind, number>();
  if (sessions.size < 3) return out;
  for (const k of DECISION_KINDS) out.set(k, [...sessions.values()].filter((s) => s.has(k)).length / sessions.size);
  return out;
}

export function preflight(store: Store, model: V3Model, event: AgentEvent, prompt: string, who = "the user"): Preflight {
  const rates = sessionRates(store, event.repo);
  const size = prompt.length;
  const predicted: Predicted[] = [];
  for (const kind of DECISION_KINDS) {
    const cue = CUES[kind]?.test(prompt) ? 0.7 : 0;
    const past = rates.get(kind) ?? 0;
    // A long, open task hits scope/approach/check_in almost surely.
    const open = size > 400 && (kind === "scope" || kind === "approach" || kind === "check_in") ? 0.5 : 0;
    const likely = Math.min(1, Math.max(cue, 0.8 * past, open));
    if (likely < 0.5) continue;
    const p = predict(model, { kind, ...(event.repo ? { repo: event.repo } : {}), context: "", ts: event.timestamp });
    predicted.push({ kind, likely, unsure: p.abstain ? 1 - p.confidence + 0.5 : 1 - p.confidence, pCheck: p.pCheck });
  }
  predicted.sort((a, b) => b.likely * b.unsure - a.likely * a.unsure);
  // Ask about the ones it can't answer: unsure (abstains), or it expects them to want a check.
  const askable = predicted.filter((p) => p.unsure >= 0.5 || p.pCheck >= 0.5).slice(0, MAX_QUESTIONS);
  const questions = askable.map((p) => ({ kind: p.kind, text: QUESTION[p.kind] }));
  const context = `predicted: ${predicted.map((p) => p.kind).join(", ") || "none"}`;
  return {
    predicted,
    questions,
    context,
    instruction: (qs) =>
      qs.length
        ? [`Personify: before you start, ask ${who} these ${qs.length === 1 ? "question" : `${qs.length} questions`} in ONE message (one question per line), then work from their answers without interrupting again:`, ...qs.map((q, i) => `${i + 1}. ${q.text} (${labelOfKind(q.kind).toLowerCase()})`)].join("\n")
        : "",
  };
}
