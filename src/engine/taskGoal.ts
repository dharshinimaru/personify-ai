/**
 * Task goal capture. On prompt_submit the FIRST prompt of a session creates a Task whose goal is
 * a short redacted summary (pasted-content wrappers stripped); later prompts append as redirections (the goal keeps the first
 * summary plus the last few redirections).
 *
 * PRIVACY: the raw prompt exists only as the argument to captureGoal. What is stored is
 * redactSummary(first sentence, 160): code blocks, emails, keys, URLs-with-creds and paths are
 * scrubbed and the text is hard-capped. Runs inside the hook's short observe timeout, so there
 * is no LLM call here.
 */
import type { AgentEvent, Task } from "../shared/schema.js";
import { redactSummary } from "../ingest/decisions.js";
import type { Store } from "../daemon/store.js";

export const GOAL_MAX = 160;
export const MAX_REDIRECTIONS = 3;
const SEP = "\n+ ";

export const taskIdFor = (sessionId: string): string => `task_${sessionId}`;

/** First goal line and the redirections appended after it. */
export function splitGoal(goal: string): { goal: string; redirections: string[] } {
  const [first = "", ...rest] = goal.split(SEP);
  return { goal: first, redirections: rest };
}

/** The most recent non-trivial user request: the last redirection, else the first goal. */
export function latestGoal(goal: string): string {
  const { goal: first, redirections } = splitGoal(goal);
  return redirections[redirections.length - 1] ?? first;
}

const PASTE_BLOCK = /<\\?pasted_content\b[^>]*>([\s\S]*?)(?:<\\?\/pasted_content\b[^>]*>|$)/gi;
const SYSTEM_BLOCK = /<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/gi;

/** First line with real words: skips blanks, code fences, tags, rules and bare punctuation. */
function firstMeaningfulLine(text: string): string {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("```") || line.startsWith("<") || /^[-=*_#>\s]+$/.test(line)) continue;
    if ((line.match(/[A-Za-z]{2,}/g) ?? []).length < 2) continue;
    return line;
  }
  return "";
}

/**
 * Goal line from a raw prompt. `<pasted_content>` wrappers are stripped: the user's own words
 * outside the paste win; if the prompt is only a paste, the paste's first meaningful line is used.
 */
export function summarizePrompt(prompt: string): string {
  const withoutSystem = prompt.replace(SYSTEM_BLOCK, " ");
  const pasted = [...withoutSystem.matchAll(PASTE_BLOCK)].map((m) => m[1] ?? "").join("\n");
  const typed = withoutSystem.replace(PASTE_BLOCK, " ").replace(/```[\s\S]*?(```|$)/g, " [code] ");
  const line = firstMeaningfulLine(typed) || firstMeaningfulLine(pasted.replace(/```[\s\S]*?```/g, "\n")) // closed fences only: a lone fence must not eat the paste;
  const first = line.split(/(?<=[.!?])\s+/)[0] ?? "";
  return redactSummary(first, GOAL_MAX);
}

/** Acknowledgements like "yes" or "continue" are not redirections. */
export const isTrivial = (summary: string): boolean => summary.split(/\s+/).filter(Boolean).length < 3;

export function captureGoal(store: Store, event: AgentEvent, rawPrompt: unknown): Task | undefined {
  if (typeof rawPrompt !== "string" || !rawPrompt.trim()) return undefined;
  const summary = summarizePrompt(rawPrompt);
  if (!summary) return undefined;
  const id = taskIdFor(event.sessionId);
  const existing = store.getTask(id);
  if (!existing) {
    const task: Task = {
      id,
      sessionId: event.sessionId,
      agent: event.agent,
      goal: summary,
      definitionOfDone: [],
      outOfScope: [],
      confirmedByUser: false,
      startedAt: event.timestamp,
    };
    store.upsertTask(task);
    return task;
  }
  if (isTrivial(summary)) return existing;
  const { goal, redirections } = splitGoal(existing.goal);
  if (redirections[redirections.length - 1] === summary) return existing;
  const next = [...redirections, summary].slice(-MAX_REDIRECTIONS);
  const task: Task = { ...existing, goal: [goal, ...next].join(SEP) };
  store.upsertTask(task);
  return task;
}
