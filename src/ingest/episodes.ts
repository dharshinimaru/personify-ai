/**
 * History as episodes: one agent turn (everything between two user messages) plus the user's next
 * message, which is what labels it. Used by `personify audit` and the replay metrics.
 *
 * PRIVACY: raw text lives in memory only. Nothing here is persisted.
 */
import { relative, isAbsolute } from "node:path";
import { parseTranscriptText, type ParsedTurn } from "./claudeTranscripts.js";
import type { ToolUse } from "../shared/schema.js";
import { summarizePrompt, isTrivial } from "../engine/taskGoal.js";

export interface AskCall {
  input: unknown;
  /** question text -> answer, from the tool result; empty when it was refused or never answered. */
  answers: { q: string; a: string }[];
}

export interface Episode {
  sessionId: string;
  repo: string;
  cwd: string;
  /** When the user message that started the turn arrived. */
  start: string;
  /** Redacted one-line goal of the session and the later requests, as the live task capture keeps them. */
  goal: string;
  redirections: string[];
  /** Tool calls in the turn, AskUserQuestion excluded. */
  actions: ToolUse[];
  asks: AskCall[];
  /** Ids of tool calls that failed or were refused. */
  failed?: string[];
  /** Files this turn edited that the user changed afterwards. */
  rewritten?: string[];
  /** The agent's last text in the turn (raw, in memory). */
  finalText: string;
  /** The user's next message and when it arrived; absent for a session's last turn. */
  next?: string;
  nextAt?: string;
}

export interface SessionHistory {
  sessionId: string;
  repo: string;
  episodes: Episode[];
  /** Timestamps of every user message, in order. */
  userTimes: string[];
  /** Permission modes seen in the transcript. */
  modes: string[];
  /** Files the harness reported as changed outside the agent after the agent had edited them. */
  userEditedAfterAgent: number;
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

export const pathOf = (input: unknown): string | undefined => {
  const r = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  for (const k of ["file_path", "notebook_path", "path"]) if (typeof r[k] === "string" && r[k]) return r[k] as string;
  return undefined;
};

/** Repo-relative when inside the repo, else the path as given. */
export function relPath(path: string, cwd: string): string {
  if (!cwd || !isAbsolute(path)) return path;
  const r = relative(cwd, path);
  return r && !r.startsWith("..") ? r : path;
}

function parseAnswers(content: string): { q: string; a: string }[] {
  const out: { q: string; a: string }[] = [];
  const re = /"((?:[^"\\]|\\.)*)"\s*=\s*"((?:[^"\\]|\\.)*)"/g;
  for (let m = re.exec(content); m; m = re.exec(content)) out.push({ q: m[1]!.replace(/\\"/g, '"'), a: m[2]!.replace(/\\"/g, '"') });
  return out;
}

/** Modes and outside-the-agent file changes, which the turn parser drops. */
function extras(text: string, editedByAgent: Set<string>): { modes: string[]; changed: number } {
  const modes = new Set<string>();
  const changed = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.includes('"permissionMode"') && !line.includes('"edited_text_file"')) continue;
    try {
      const o = JSON.parse(line) as { permissionMode?: unknown; attachment?: { type?: unknown; filename?: unknown } };
      if (typeof o.permissionMode === "string") modes.add(o.permissionMode);
      const a = o.attachment;
      if (a?.type === "edited_text_file" && typeof a.filename === "string" && editedByAgent.has(a.filename)) changed.add(a.filename);
    } catch {
      /* torn line */
    }
  }
  return { modes: [...modes], changed: changed.size };
}

/** One transcript file's text -> its sessions as episodes. */
export function sessionsFromTranscript(text: string): SessionHistory[] {
  const bySession = new Map<string, ParsedTurn[]>();
  for (const t of parseTranscriptText(text, { maxToolResultChars: 4000 })) {
    const g = bySession.get(t.sessionId);
    if (g) g.push(t);
    else bySession.set(t.sessionId, [t]);
  }
  const edited = new Set<string>();
  const out: SessionHistory[] = [];
  for (const [sessionId, turns] of bySession) {
    const episodes: Episode[] = [];
    const userTimes: string[] = [];
    let goal = "";
    let redirections: string[] = [];
    let cur: Episode | undefined;
    const askById = new Map<string, AskCall>();
    const editedIn = new Map<string, Episode>();
    for (const t of turns) {
      if (t.userEdited !== undefined) {
        const ep = editedIn.get(t.userEdited);
        if (ep) (ep.rewritten ??= []).push(t.userEdited);
        editedIn.delete(t.userEdited);
        continue;
      }
      if (t.role === "user" && t.isHuman) {
        userTimes.push(t.timestamp);
        if (cur) {
          cur.next = t.text;
          cur.nextAt = t.timestamp;
        }
        const summary = summarizePrompt(t.text);
        if (!goal) goal = summary;
        else if (summary && !isTrivial(summary) && redirections[redirections.length - 1] !== summary) redirections = [...redirections, summary].slice(-3);
        cur = { sessionId, repo: t.repo, cwd: t.cwd, start: t.timestamp, goal: goal || "unknown goal", redirections: [...redirections], actions: [], asks: [], finalText: "" };
        episodes.push(cur);
        continue;
      }
      if (!cur) continue;
      if (t.role === "assistant") {
        if (t.text.trim()) cur.finalText = t.text;
        for (const u of t.toolUses) {
          if (u.name === "AskUserQuestion") {
            const call: AskCall = { input: u.input, answers: [] };
            cur.asks.push(call);
            askById.set(u.id, call);
          } else {
            cur.actions.push(u);
            const p = pathOf(u.input);
            if (p && EDIT_TOOLS.has(u.name)) {
              edited.add(p);
              editedIn.set(p, cur);
            }
            // Text before a tool call is narration, not the closing message.
            cur.finalText = "";
          }
        }
        continue;
      }
      for (const r of t.toolResults) {
        if (r.isError) (cur.failed ??= []).push(r.toolUseId);
        const call = askById.get(r.toolUseId);
        if (call && !r.isError) call.answers = parseAnswers(r.content ?? "");
      }
    }
    if (episodes.length === 0) continue;
    out.push({ sessionId, repo: episodes[0]!.repo, episodes, userTimes, modes: [], userEditedAfterAgent: 0 });
  }
  if (out.length > 0) {
    const x = extras(text, edited);
    out[0]!.modes = x.modes;
    out[0]!.userEditedAfterAgent = x.changed;
  }
  return out;
}
