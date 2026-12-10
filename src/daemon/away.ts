/**
 * Away mode. "Away" means no message from you for N minutes (default 10).
 *
 * With away mode on (`personify away on`, off by default) and you away, anything that would have
 * waited for you is denied instead, with a reason the agent can act on, and queued in the inbox.
 * Nothing held is ever run. With away mode off, nothing here changes any answer. Fails open: any
 * error leaves the answer as it was. Claude Code only.
 */
import type { AgentEvent, HookAction, UserSettings } from "../shared/schema.js";
import type { InboxRecord, Store } from "./store.js";
import { neverAutoReason } from "./autoAnswer.js";
import { cleanQuestion, dedupeKey, DEDUPE_WINDOW_MS } from "./escalate.js";
import { redactSummary } from "../ingest/decisions.js";
import { repoFromCwd } from "../engine/repoScope.js";
import { questionFromText, questionsFromTool } from "../engine/behaviour/questionGuard.js";
import { describeChange } from "../engine/behaviour/objection.js";
import { settle } from "../engine/behaviour/ledger.js";

export const DEFAULT_AWAY_MINUTES = 10;
const MODE = "away_mode";
const MINUTES = "away_minutes";
const LAST_USER = "last_user_ts";
const LAST_STRETCH = "away_last_stretch";

export const awayModeOn = (store: Store): boolean => store.getKv(MODE) === "on";
export const setAwayMode = (store: Store, on: boolean): void => store.setKv(MODE, on ? "on" : "off");
export const awayMinutes = (store: Store): number => {
  const n = Number(store.getKv(MINUTES));
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_AWAY_MINUTES;
};
export const setAwayMinutes = (store: Store, n: number): void => store.setKv(MINUTES, String(n));

/** When your last message arrived, if that was long enough ago for you to count as away. */
export function awaySince(store: Store, now: Date): string | undefined {
  const last = store.getKv(LAST_USER);
  if (!last) return undefined;
  return now.getTime() - Date.parse(last) >= awayMinutes(store) * 60_000 ? last : undefined;
}

export interface Stretch {
  from: string;
  to: string;
}

/** You said something. Returns the away stretch this ends, if it ends one. */
export function noteUser(store: Store, at: string): Stretch | undefined {
  const from = awaySince(store, new Date(at));
  store.setKv(LAST_USER, at);
  if (!from) return undefined;
  const stretch = { from, to: at };
  store.setKv(LAST_STRETCH, JSON.stringify(stretch));
  return stretch;
}

export function lastStretch(store: Store): Stretch | undefined {
  try {
    const s = JSON.parse(store.getKv(LAST_STRETCH) ?? "") as Stretch;
    return typeof s.from === "string" && typeof s.to === "string" ? s : undefined;
  } catch {
    return undefined;
  }
}

export function awayReason(name: string): string {
  const who = name === "the user" ? "The user" : name;
  return `Personify: ${who === "The user" ? "the user" : who} is away. This needs their decision and is queued in their inbox. Don't retry it; continue with other parts of the task, or stop and summarize if nothing else is possible.`;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

interface Held {
  why: string;
  tool?: string;
  what?: string;
}

/** What in this event would wait for you, given the answer so far. Null = nothing. */
function needsUser(store: Store, event: AgentEvent, payload: unknown, action: HookAction): Held | null {
  const p = isObj(payload) ? payload : {};
  const raw = isObj(p.tool_input) ? p.tool_input : undefined;
  if (action.action === "deny" || action.action === "answer") return null; // already answered

  if (event.kind === "stop") {
    const msg = typeof p.last_assistant_message === "string" ? p.last_assistant_message : "";
    if (p.stop_hook_active === true || !/\?[\s"'`)\]*_]*$/.test(msg.trimEnd())) return null;
    const q = questionFromText(msg)?.text ?? msg.trimEnd().split("\n").pop()!;
    return { why: `Question: ${redactSummary(q, 200)}` };
  }
  if ((event.kind !== "pre_tool" && event.kind !== "permission_request") || !event.tool) return null;
  const tool = event.tool.name;
  if (tool === "AskUserQuestion") {
    const text = questionsFromTool(raw ?? event.tool.input).map((q) => q.text).join(" / ");
    return { why: `Question: ${redactSummary(text || "the agent asked you something", 200)}`, tool };
  }
  const what = describeChange(event);
  if (action.action === "escalate") return { why: action.question, tool, what };
  if (event.kind === "permission_request") return { why: "Permission prompt", tool, what };
  const redLines = (store.getSettings() as UserSettings | undefined)?.redLines ?? [];
  // A neutral type, so a destructive-looking action still gets its red line and credential check.
  const never = neverAutoReason(event, "ask_or_proceed", redLines, raw);
  return never && /^(red_line|credential):/.test(never) ? { why: `Red line (${never.replace(":", ": ")})`, tool, what } : null;
}

/** The denial to send instead of `action`, or undefined to leave it as it is. */
export function holdWhileAway(store: Store | undefined, rawEvent: AgentEvent, payload: unknown, action: HookAction, name: () => string): HookAction | undefined {
  try {
    if (!store || rawEvent.agent !== "claude_code" || !awayModeOn(store) || !awaySince(store, new Date(rawEvent.timestamp))) return undefined;
    const info = repoFromCwd(rawEvent.cwd, rawEvent.repo);
    const event: AgentEvent = info.repo ? { ...rawEvent, repo: info.repo } : rawEvent;
    const held = needsUser(store, event, payload, action);
    if (!held) return undefined;
    try {
      queue(store, event, payload, held);
    } catch {
      return undefined; // if it can't be queued, don't deny it: let it wait for you as usual
    }
    return { action: "deny", reason: awayReason(name()) };
  } catch {
    return undefined;
  }
}

function queue(store: Store, event: AgentEvent, payload: unknown, held: Held): void {
  const rec: InboxRecord = {
    id: dedupeKey(event, payload) ?? `held:${event.id}`,
    decisionId: `held:${event.id}`,
    sessionId: event.sessionId,
    agent: event.agent,
    ...(event.repo ? { repo: event.repo } : {}),
    question: cleanQuestion(held.why),
    status: "open",
    createdAt: event.timestamp,
    kind: "held",
    ...(held.tool ? { tool: held.tool } : {}),
    ...(held.what ? { what: held.what } : {}),
  };
  const open = store.listInbox({ status: "open" });
  // The engine's own row for this question becomes the held one.
  for (const r of open) if (r.kind === "question" && r.id.startsWith(`bh:${event.id}:`)) store.resolveInbox(r.id, "dismissed");
  const age = (r: InboxRecord): number => Date.parse(rec.createdAt) - Date.parse(r.createdAt);
  const repeat = open.some((r) => r.kind === "held" && r.sessionId === rec.sessionId && r.what === rec.what && r.question === rec.question && age(r) >= 0 && age(r) < DEDUPE_WINDOW_MS);
  if (!repeat) store.insertInbox(rec);

  // It never ran and you never saw it, so nothing you say later is a verdict on these guesses.
  const guesses = store.listBehaviour({ sessionId: event.sessionId }).filter((r) => r.outcome === "pending" && !r.auto);
  for (const r of guesses) {
    if (r.id.startsWith(`bh:${event.id}`) || (r.behaviour === "objection" && held.what !== undefined && r.what === held.what)) settle(store, r.id, "noise");
  }
}
