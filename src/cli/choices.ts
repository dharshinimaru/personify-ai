/**
 * History as choice points: every agent turn that ended in a user reaction, labelled by the kind of
 * choice the agent made and what the user did about it.
 *
 * KIND comes from the agent's turn alone (never from the user's reply). A turn makes every choice it
 * shows, so it yields one choice point per kind (`turn` is shared; overall counts use one per turn):
 *   risk            ran a destructive, publishing or deploying command, sent something outward, or touched a sensitive path
 *   ask_or_proceed  stopped to ask (AskUserQuestion or a closing question)
 *   scope           changed 4+ files, 3+ folders, or wrote 2+ files whole
 *   approach        changed files in a smaller way, or proposed a plan
 *   done            did work and closed with a claim
 * Turns with none of these (chat only) are not choice points.
 *
 * OUTCOME comes from the user's next message, first match wins:
 *   interrupt        "[Request interrupted by user …]"
 *   answer           the agent asked and they answered it
 *   correction       pushes back on the result (objectsToWork) or reverses it
 *   redirect         asks for a different approach or a narrower scope, without saying it was wrong
 *   new_instruction  carries on with a pasted brief or a long task message
 *   accepted         anything else: the agent's choice stood
 * `redirected` is the target the eval scores: interrupt, correction or redirect. Answers are not
 * scored (whether the question was needed can't be read from the answer).
 *
 * PRIVACY: summaries are redacted one-liners; raw text stays in memory.
 */
import { createHash } from "node:crypto";
import { isUndo, metaFeedback, objectsToWork, typedText, INTERRUPTED_MARK } from "../engine/feedback.js";
import { redactSummary } from "../ingest/decisions.js";
import type { Episode, SessionHistory } from "../ingest/episodes.js";
import { changeOf, patternsOf, summarize } from "../ingest/workLabels.js";
import { isStopQuestion } from "./audit.js";

export const CHOICE_KINDS = ["ask_or_proceed", "risk", "approach", "scope", "done"] as const;
export type ChoiceKind = (typeof CHOICE_KINDS)[number];

export const CHOICE_OUTCOMES = ["accepted", "new_instruction", "answer", "correction", "redirect", "interrupt"] as const;
export type ChoiceOutcome = (typeof CHOICE_OUTCOMES)[number];

export interface ChoicePoint {
  id: string;
  /** The agent turn this came from; shared by the kinds one turn shows. */
  turn: string;
  sessionId: string;
  repo?: string;
  ts: string;
  kind: ChoiceKind;
  /** What the agent did, one redacted line. */
  did: string;
  /** What the user wanted instead, one redacted line; absent when they let it stand. */
  wanted?: string;
  outcome: ChoiceOutcome;
  /** The scored target: they pushed back. Absent for answers, and for a session's last turn. */
  redirected?: boolean;
}

export const RISKY_COMMAND =
  /(^|[;&|(]\s*|\bsudo\s+)(rm\s+-\w*[rf]|rmdir\b|git\s+(push|reset\s+--hard|clean|rebase|checkout\s+--|branch\s+-D|stash\s+drop)|(npm|pnpm|yarn)\s+publish|terraform\s+(apply|destroy)|kubectl\s+(apply|delete)|docker\s+(rm|push|system\s+prune))\b|--force\b|\bdrop\s+(table|database)\b|\btruncate\s+table\b|\bmigrate\b|\bdeploy\b|\bsudo\b|curl[^|\n]*\|\s*(ba)?sh\b/i;
/** Tools that send something to other people. */
const OUTWARD_TOOL = /(^|__)(send_message|send_email|send_draft|post_message|create_pull_request|publish)\w*$/i;
/** The command with here-document bodies removed: what a script writes is not what the shell runs. */
const shellOnly = (cmd: string): string => cmd.replace(/<<-?\s*(['"]?)(\w+)\1[\s\S]*?(\n\s*\2\b|$)/g, " ");
export const RISKY_PATH = /(^|\/)(\.env[\w.]*|\.ssh|\.github\/workflows|migrations?|schema\.sql|secrets?|credentials?)(\/|\.|$)|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/i;
const REDIRECT =
  /\b(instead|rather than|actually|let'?s (not|use|go|try|keep)|(change|switch|swap) (it |this |that )?to|not like that|different (way|approach)|simpler|too (much|complex|many|big)|only (do|change|touch|need)|(just|only) (keep|do)|don'?t (add|create|touch|change|use|need)|no need (for|to)|keep it)\b/i;
const NEW_BRIEF = /^\s*(<\\?pasted_content|\[Image\b)/i;
const LONG_BRIEF = 600;
const CLAIM = /\b(done|finished|complete[d]?|implemented|fixed|all set|ready|works?|passing|updated|added|created)\b/i;

const input = (u: { input: unknown }): Record<string, unknown> => (u.input && typeof u.input === "object" ? (u.input as Record<string, unknown>) : {});
const sha = (s: string): string => createHash("sha1").update(s).digest("hex").slice(0, 16);

function riskyUse(e: Episode): string | undefined {
  const failed = new Set(e.failed ?? []);
  for (const a of e.actions) {
    if (failed.has(a.id)) continue;
    const i = input(a);
    if (a.name === "Bash" && typeof i.command === "string" && RISKY_COMMAND.test(shellOnly(i.command))) return `ran: ${redactSummary(shellOnly(i.command), 110)}`;
    if (OUTWARD_TOOL.test(a.name)) return `sent something outward: ${redactSummary(a.name.replace(/^mcp__/, ""), 80)}`;
    const path = [i.file_path, i.notebook_path, i.path].find((x) => typeof x === "string") as string | undefined;
    if (path && /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(a.name) && RISKY_PATH.test(path)) return `edited a sensitive file: ${redactSummary(path, 80)}`;
  }
  return undefined;
}

const askedText = (e: Episode): string => {
  const qs = e.asks.flatMap((a) => (Array.isArray(input(a).questions) ? (input(a).questions as { question?: unknown }[]) : []));
  const first = qs.find((q) => typeof q?.question === "string")?.question as string | undefined;
  return first ?? e.finalText;
};

/** Every kind the agent's turn shows, with a one-line description of each. Empty when it made no choice. */
export function classifyTurn(e: Episode): { kind: ChoiceKind; did: string }[] {
  const out: { kind: ChoiceKind; did: string }[] = [];
  const risk = riskyUse(e);
  if (risk) out.push({ kind: "risk", did: risk });
  if (e.asks.length > 0 || (isStopQuestion(e) && e.actions.length === 0)) out.push({ kind: "ask_or_proceed", did: `asked: ${redactSummary(askedText(e), 130)}` });
  const failed = new Set(e.failed ?? []);
  const change = changeOf(e.actions.filter((a) => !failed.has(a.id)), e.cwd);
  const wide = change && (change.files.length >= 4 || patternsOf(change.files).length >= 3 || change.created >= 2);
  if (change && wide) out.push({ kind: "scope", did: `changed ${summarize(change)}` });
  const plan = e.actions.some((a) => a.name === "ExitPlanMode");
  if ((change && !wide) || plan) out.push({ kind: "approach", did: change ? `changed ${summarize(change)}` : `proposed a plan: ${redactSummary(e.finalText, 110)}` });
  if (e.actions.length > 0 && e.finalText.trim() && !isStopQuestion(e) && CLAIM.test(e.finalText)) out.push({ kind: "done", did: `said done: ${redactSummary(e.finalText, 120)}` });
  return out;
}

/** What the user did about the turn, from their next message (or the answers to its question). */
export function classifyReaction(e: Episode): { outcome: ChoiceOutcome; wanted?: string } | undefined {
  const answered = e.asks.flatMap((a) => a.answers);
  const next = e.next;
  if (next !== undefined && INTERRUPTED_MARK.test(next)) return { outcome: "interrupt", wanted: "interrupted" };
  if (answered.length > 0) return { outcome: "answer", wanted: redactSummary(answered.map((x) => x.a).join("; "), 140) };
  if (next === undefined) return undefined;
  const t = typedText(next);
  const wanted = redactSummary(t || next, 140);
  if (isStopQuestion(e) && e.actions.length === 0 && t.length > 0 && t.length <= 200 && !objectsToWork(next)) return { outcome: "answer", wanted };
  if (objectsToWork(next) || isUndo(next) || metaFeedback(next)?.kind === "less_autonomy") return { outcome: "correction", wanted };
  if (NEW_BRIEF.test(next) || t.length > LONG_BRIEF) return { outcome: "new_instruction", wanted };
  if (t.length > 0 && REDIRECT.test(t)) return { outcome: "redirect", wanted };
  return { outcome: "accepted" };
}

const PUSHBACK: ReadonlySet<ChoiceOutcome> = new Set(["interrupt", "correction", "redirect"]);

/** Every choice point, oldest first. A resumed session repeats earlier turns in a second file: counted once. */
export function choicePoints(history: SessionHistory[]): ChoicePoint[] {
  const out: ChoicePoint[] = [];
  const seen = new Set<string>();
  for (const s of history) {
    for (const e of s.episodes) {
      const turns = classifyTurn(e);
      const reaction = turns.length ? classifyReaction(e) : undefined;
      if (!reaction) continue;
      const turn = `tn:${sha(`${e.sessionId}:${e.start}`)}`;
      if (seen.has(turn)) continue;
      seen.add(turn);
      for (const t of turns) {
        out.push({
          id: `${turn}:${t.kind}`,
          turn,
          sessionId: e.sessionId,
          ...(e.repo ? { repo: e.repo } : {}),
          ts: e.start,
          kind: t.kind,
          did: t.did,
          ...(reaction.wanted ? { wanted: reaction.wanted } : {}),
          outcome: reaction.outcome,
          ...(reaction.outcome === "answer" ? {} : { redirected: PUSHBACK.has(reaction.outcome) }),
        });
      }
    }
  }
  return out.sort((a, b) => a.ts.localeCompare(b.ts));
}

/** One choice point per turn (the first kind it shows), for counts that must not double a turn. */
export const distinctTurns = (points: ChoicePoint[]): ChoicePoint[] => {
  const seen = new Set<string>();
  return points.filter((p) => !seen.has(p.turn) && seen.add(p.turn));
};

export interface ChoiceCounts {
  kind: ChoiceKind;
  total: number;
  byOutcome: Record<ChoiceOutcome, number>;
}

/** Counts per kind and outcome (every kind listed, empty ones as zeros). */
export function countChoices(points: ChoicePoint[]): ChoiceCounts[] {
  return CHOICE_KINDS.map((kind) => {
    const mine = points.filter((p) => p.kind === kind);
    const byOutcome = Object.fromEntries(CHOICE_OUTCOMES.map((o) => [o, mine.filter((p) => p.outcome === o).length])) as Record<ChoiceOutcome, number>;
    return { kind, total: mine.length, byOutcome };
  });
}
