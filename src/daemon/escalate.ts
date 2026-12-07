/**
 * Escalation (Track B): when the engine returns `escalate`, record it in the
 * inbox and tell the user. Notifications are best-effort and must never delay
 * or break the hook response.
 *
 * Privacy: the inbox/notification text is the agent's question only, with control
 * characters stripped and length capped. Never prompt text or code.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import type { AgentEvent, HookAction, UserSettings } from "../shared/schema.js";
import type { InboxRecord, Store } from "./store.js";

export const MAX_QUESTION_CHARS = 280;
export const NOTIFY_TITLE = "personify: your input is needed";
const SLACK_TIMEOUT_MS = 3000;
const OSASCRIPT_TIMEOUT_MS = 3000;

/** Notifiers resolve when delivered, resolve "skipped" when not applicable, and reject on failure. */
export type NotifyResult = void | "skipped";

export interface Notifier {
  desktop(title: string, message: string): Promise<NotifyResult>;
  slack(webhookUrl: string, text: string): Promise<NotifyResult>;
}

/** Without a tool_use_id, a repeat of the same question in the same session within this window is a duplicate. */
export const DEDUPE_WINDOW_MS = 60_000;

type EscalateAction = Extract<HookAction, { action: "escalate" }>;

/** Strip control characters, collapse whitespace, cap length. */
export function cleanQuestion(q: unknown): string {
  const s = typeof q === "string" ? q : "";
  // eslint-disable-next-line no-control-regex
  const flat = s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > MAX_QUESTION_CHARS ? flat.slice(0, MAX_QUESTION_CHARS - 1) + "…" : flat;
}

/** macOS notification. The text is passed as argv, never interpolated into the script. */
export function desktopNotify(title: string, message: string): Promise<NotifyResult> {
  if (process.platform !== "darwin") return Promise.resolve("skipped");
  return new Promise((resolve, reject) => {
    try {
      execFile(
        "osascript",
        [
          "-e", "on run argv",
          "-e", "display notification (item 1 of argv) with title (item 2 of argv)",
          "-e", "end run",
          message,
          title,
        ],
        { timeout: OSASCRIPT_TIMEOUT_MS },
        (err) => (err ? reject(err) : resolve()),
      );
    } catch (e) {
      reject(e);
    }
  });
}

/** Slack incoming webhook. https only. Rejects on a non-https URL, network error, or non-2xx. */
export async function slackNotify(webhookUrl: string, text: string): Promise<NotifyResult> {
  if (!/^https:\/\//i.test(webhookUrl)) throw new Error("webhook url must be https");
  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`http ${res.status}`);
}

export const defaultNotifier: Notifier = { desktop: desktopNotify, slack: slackNotify };

export interface EscalateDeps {
  notifier?: Notifier;
  log?: (msg: string) => void;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Where the escalation came from; used to dedupe one tool call seen by several hooks. */
export interface EscalateContext {
  nativeEvent?: string;
  raw?: unknown;
}

/**
 * One tool call = one inbox row. When the raw payload has a tool_use_id the row id is derived from
 * (session_id, tool_use_id), identical for every hook that sees the call. Otherwise undefined.
 */
export function dedupeKey(event: AgentEvent, raw: unknown): string | undefined {
  const id = isObj(raw) && typeof raw.tool_use_id === "string" && raw.tool_use_id ? raw.tool_use_id : undefined;
  if (!id) return undefined;
  const h = createHash("sha256").update(`${event.sessionId}\u0000${id}`).digest("hex").slice(0, 24);
  return `esc:${h}`;
}

export function buildInboxRecord(
  action: EscalateAction,
  event: AgentEvent,
  now = new Date(),
  key?: string,
): InboxRecord {
  const rec: InboxRecord = {
    id: key ?? action.decisionId,
    decisionId: action.decisionId, // the engine's id, kept so answers can be linked back
    sessionId: event.sessionId,
    agent: event.agent,
    question: cleanQuestion(action.question),
    status: "open",
    createdAt: now.toISOString(),
  };
  if (event.repo) rec.repo = event.repo;
  return rec;
}

function loadSettings(store: Store): UserSettings | undefined {
  try {
    return store.getSettings();
  } catch {
    return undefined;
  }
}

/** An open row for the same session and question created recently (used when there is no tool_use_id). */
function recentDuplicate(store: Store, rec: InboxRecord, now: number): boolean {
  return store
    .listInbox({ status: "open" })
    .some(
      (r) =>
        r.sessionId === rec.sessionId &&
        r.question === rec.question &&
        now - Date.parse(r.createdAt) >= 0 &&
        now - Date.parse(r.createdAt) < DEDUPE_WINDOW_MS,
    );
}

/**
 * Persist the escalation and fire notifications. Never throws. Returns a promise that
 * settles when notifications finish; callers must NOT await it on the hook path.
 * One tool call yields one row and one notification, however many hooks report it.
 * Every notification attempt and its result is logged (no question text).
 */
export function escalate(
  action: EscalateAction,
  event: AgentEvent,
  store: Store | undefined,
  deps: EscalateDeps = {},
  ctx: EscalateContext = {},
): Promise<void> {
  try {
    if (!action.decisionId) return Promise.resolve();
    const key = dedupeKey(event, ctx.raw);
    const rec = buildInboxRecord(action, event, new Date(), key);
    const via = ctx.nativeEvent ?? event.kind;
    if (store) {
      let inserted = false;
      try {
        if (!key && recentDuplicate(store, rec, Date.now())) {
          deps.log?.(`escalation duplicate suppressed id=${rec.id} via=${via}`);
          return Promise.resolve();
        }
        inserted = store.insertInbox(rec);
        if (!inserted) deps.log?.(`escalation duplicate suppressed id=${rec.id} via=${via}`);
      } catch (e) {
        deps.log?.(`inbox write failed: ${(e as Error).message}`);
        inserted = true; // still tell the user even if we could not persist
      }
      if (!inserted) return Promise.resolve();
      deps.log?.(`escalation recorded id=${rec.id} via=${via}`);
    }

    const settings = store ? loadSettings(store) : undefined;
    const desktop = settings ? settings.escalation?.desktop !== false : true;
    const slackUrl = settings?.escalation?.slackWebhookUrl;
    const notifier = deps.notifier ?? defaultNotifier;
    const where = rec.repo ? ` (${rec.repo})` : "";
    const body = `${rec.question || "An agent is waiting for your decision."}${where}`;

    const jobs: Promise<void>[] = [];
    if (desktop) jobs.push(attempt("desktop", rec.id, () => notifier.desktop(NOTIFY_TITLE, body), deps.log));
    else deps.log?.(`notify desktop skipped (disabled in settings) id=${rec.id}`);
    if (slackUrl) jobs.push(attempt("slack", rec.id, () => notifier.slack(slackUrl, `*${NOTIFY_TITLE}*\n${body}`), deps.log));
    return Promise.all(jobs).then(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

async function attempt(
  what: "desktop" | "slack",
  id: string,
  fn: () => Promise<NotifyResult>,
  log: ((m: string) => void) | undefined,
): Promise<void> {
  const t0 = Date.now();
  log?.(`notify ${what} attempt id=${id}`);
  try {
    const r = await fn();
    log?.(`notify ${what} ${r === "skipped" ? "skipped (not supported here)" : "ok"} id=${id} ms=${Date.now() - t0}`);
  } catch (e) {
    // Error text only; never the URL (a Slack webhook URL is a secret).
    const msg = ((e as Error)?.message ?? "error").replace(/https?:\/\/\S+/g, "<url>").slice(0, 120);
    log?.(`notify ${what} error id=${id} ms=${Date.now() - t0}: ${msg}`);
  }
}
