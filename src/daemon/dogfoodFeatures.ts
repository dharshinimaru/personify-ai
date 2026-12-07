/**
 * Dogfood feature builders (Track C). Pure functions: AgentEvent (+ session facts) -> the
 * typed questions and redacted `state` sent to POST /v1/decide.
 *
 * Privacy: `state` holds features only (tool name, redacted command structure, counts, path
 * shape, hashed repo). Never prompt text, assistant text, file contents, raw paths or repo names.
 * Question text/options come from AskUserQuestion and are passed through redactSummary + capped.
 */
import { createHash } from "node:crypto";
import { basename, extname } from "node:path";
import { redactSummary } from "../ingest/decisions.js";
import type { AgentEvent } from "../shared/schema.js";
import type { ChoiceQuestion, NoulQuestion, Question } from "../shared/decision.js";

export const DOGFOOD_DOMAIN = "coding";
export const MAX_OPTIONS = 32;

export const EDIT_TOOLS: ReadonlySet<string> = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

export function hashRepo(repo: string | undefined): string | undefined {
  return repo ? createHash("sha256").update(repo).digest("hex").slice(0, 12) : undefined;
}

export function pathShape(path: unknown, cwd: string): Record<string, unknown> {
  if (typeof path !== "string" || !path) return {};
  return {
    path_ext: extname(basename(path)).slice(0, 12),
    path_depth: path.split("/").filter(Boolean).length,
    path_in_repo: cwd !== "" && path.startsWith(cwd),
  };
}

/** Facts the dogfood tracker accumulates per session. All counts, no content. */
export interface SessionFacts {
  filesEdited: number;
  editCalls: number;
  toolFailures: number;
  bashRuns: number;
  lastToolFailed: boolean;
}

export interface PermissionFeatures {
  state: Record<string, unknown>;
  questions: Record<string, NoulQuestion>;
}

export function permissionDecision(event: AgentEvent, permissionMode: unknown, facts: SessionFacts): PermissionFeatures | null {
  const tool = event.tool;
  if (!tool) return null;
  const state: Record<string, unknown> = {
    event: "permission_request",
    tool: tool.name,
    ...pathShape(tool.input.file_path ?? tool.input.path, event.cwd),
    session_edits: facts.filesEdited,
    session_tool_failures: facts.toolFailures,
  };
  if (typeof tool.input.command === "string") {
    state.command = tool.input.command; // already structure-only via redactCommand
    state.command_truncated = tool.input.command_truncated === true;
  }
  if (typeof permissionMode === "string") state.permission_mode = permissionMode.slice(0, 24);
  const repo = hashRepo(event.repo);
  if (repo) state.repo = repo;
  return {
    state,
    questions: { approve: { type: "noul", instructions: "Would she approve this command?" } },
  };
}

export interface AskFeatures {
  state: Record<string, unknown>;
  questions: Record<string, ChoiceQuestion>;
  /** Redacted option labels per question key, for matching the answer later. */
  options: Record<string, string[]>;
  /** Redacted question text per key. */
  texts: Record<string, string>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const redactLabel = (s: string): string => redactSummary(s, 80).trim();

/** One choice question per eligible (single-select, 2..32 distinct options) AskUserQuestion item. */
export function askDecision(event: AgentEvent, permissionMode: unknown): AskFeatures | null {
  const raw = event.tool?.input.questions;
  if (!Array.isArray(raw)) return null;
  const questions: Record<string, ChoiceQuestion> = {};
  const options: Record<string, string[]> = {};
  const texts: Record<string, string> = {};
  raw.forEach((q, i) => {
    if (!isObj(q) || q.multiSelect === true || !Array.isArray(q.options)) return;
    const labels: string[] = [];
    for (const o of q.options) {
      const label = typeof o === "string" ? o : isObj(o) && typeof o.label === "string" ? o.label : "";
      const r = redactLabel(label);
      if (r && !labels.includes(r)) labels.push(r);
    }
    if (labels.length < 2) return;
    const text = redactSummary(typeof q.question === "string" ? q.question : "", 160).trim();
    const key = `q${i}`;
    questions[key] = {
      type: "choice",
      options: labels.slice(0, MAX_OPTIONS),
      instructions: text ? `Which option would she pick? ${text}` : "Which option would she pick?",
    };
    options[key] = labels.slice(0, MAX_OPTIONS);
    texts[key] = text;
  });
  if (Object.keys(questions).length === 0) return null;
  const state: Record<string, unknown> = { event: "ask_user_question", n_questions: Object.keys(questions).length };
  if (typeof permissionMode === "string") state.permission_mode = permissionMode.slice(0, 24);
  const repo = hashRepo(event.repo);
  if (repo) state.repo = repo;
  return { state, questions, options, texts };
}

/** Does the last assistant message end in a question (allowing trailing quotes/markdown)? */
export function endsInQuestion(message: unknown): boolean {
  return typeof message === "string" && /\?[\s"'`)\]*_]*$/.test(message.trimEnd());
}

export interface StopFeatures {
  state: Record<string, unknown>;
  questions: Record<string, Question>;
}

export function stopQuestionDecision(event: AgentEvent, message: unknown, permissionMode: unknown): StopFeatures {
  const state: Record<string, unknown> = {
    event: "stop_question",
    message_len: typeof message === "string" ? message.length : 0,
  };
  if (typeof permissionMode === "string") state.permission_mode = permissionMode.slice(0, 24);
  const repo = hashRepo(event.repo);
  if (repo) state.repo = repo;
  return {
    state,
    questions: { proceed: { type: "noul", instructions: "Would she answer yes and tell the agent to go ahead?" } },
  };
}

export function doneDecision(event: AgentEvent, message: unknown, permissionMode: unknown, facts: SessionFacts): StopFeatures {
  const state: Record<string, unknown> = {
    event: "done_claim",
    message_len: typeof message === "string" ? message.length : 0,
    files_changed: facts.filesEdited,
    edit_calls: facts.editCalls,
    tool_failures: facts.toolFailures,
    bash_runs: facts.bashRuns,
    last_tool_failed: facts.lastToolFailed,
  };
  if (typeof permissionMode === "string") state.permission_mode = permissionMode.slice(0, 24);
  const repo = hashRepo(event.repo);
  if (repo) state.repo = repo;
  return {
    state,
    questions: { done: { type: "noul", instructions: "Would she accept this as done?" } },
  };
}
