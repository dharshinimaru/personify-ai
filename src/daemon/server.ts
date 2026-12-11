#!/usr/bin/env node
/**
 * Local daemon (Track B). Watch-only for now: normalize -> store -> decide -> format.
 * Privacy: never log payloads or prompt text.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { DEFAULT_PORT, type EventRequest, type EventResponse, type HealthResponse } from "../shared/api.js";
import type { AgentEvent, AgentName, DecisionType, HookAction } from "../shared/schema.js";
import { canonicalPermission, permissionModeKey } from "./agents.js";
import { openStore, personifyHome, type Store } from "./store.js";
import { isOptedOut } from "./optOut.js";
import { normalizeClaudeCode } from "./normalize/claudeCode.js";
import { formatClaudeCode } from "./format/claudeCode.js";
import { normalize as normalizeCodex } from "./normalize/codex.js";
import { format as formatCodex } from "./format/codex.js";
import { normalize as normalizeCursor } from "./normalize/cursor.js";
import { format as formatCursor } from "./format/cursor.js";
import { acquirePidfile, removePidfile } from "./lifecycle.js";
import { defaultNotifier, escalate, type Notifier } from "./escalate.js";
import { clearOffer, modeOf, neverAutoReason, permissionType, readRecords, setMode, takeNewOffers, type PermissionRecord } from "./autoAnswer.js";
import { awaySince, holdWhileAway, noteUser, type Stretch } from "./away.js";
import { awaySummary, isEmpty, oneLine, renderAway } from "./awayReport.js";
import { userName } from "../engine/localLlm.js";
import { askedFor } from "./agentRules.js";
import { notePermission } from "../persona/capture.js";
import { checkDue } from "../persona/later.js";
import { gatesFor, trustLevel } from "./trust.js";
import { noteAnswered, notifyFirstAnswer } from "./firstAnswer.js";
import { repoFromCwd } from "../engine/repoScope.js";
import { armFor } from "../v3/experiment.js";
import { endSession } from "../v3/log.js";
import { withUserLine } from "./format/userLine.js";
import { endLine, HEARD, noteCall, startLine } from "../ui/visible.js";
import { saveAudit } from "../ui/audit.js";
import { countError, errorCodeOf } from "../share/errors.js";
import { shareTick } from "../share/send.js";
import { makeEnv } from "../cli/env.js";
import { announceKinds, dailyDigest } from "../ui/notify.js";
import { ensureInstalled } from "../ui/autoOn.js";
import { isCapped, reliability, verySure } from "../v3/autonomy.js";
import { logAnswered } from "../v3/consult.js";
import { markPaused } from "../ui/paused.js";
import { buildReinjectContext } from "./contextKeeper.js";
import { loadDogfood, type Dogfood } from "./dogfood.js";
import {
  DEFAULT_TIMEOUTS,
  loadEngine,
  runEngine,
  stubHandle,
  type EngineHandle,
  type EngineTimeouts,
} from "./engine.js";

const VERSION = "0.0.1";
export const MAX_BODY_BYTES = 1024 * 1024;

const NOOP: EventResponse = { exitCode: 0 };

export interface StartServerOptions {
  port?: number;
  /** Injected store (tests). The server closes it when the server closes. */
  store?: Store;
  /** Path for the store when none is injected. Omit for the default path. */
  dbPath?: string;
  /** Engine `handle`. Omit to load src/engine (falls back to an allow stub). */
  engine?: EngineHandle;
  /** Engine deadlines. Defaults: decision events 4s, observe events 300ms. */
  timeouts?: EngineTimeouts;
  /** Diagnostics sink. Never receives payloads or prompt text. */
  log?: (msg: string) => void;
  /** Escalation notifier (tests). Defaults to osascript + optional Slack webhook. */
  notifier?: Notifier;
  /** Dogfood client: shadow decide + outcome reports to the Personify API. Omit to disable. */
  dogfood?: Dogfood | null;
  /** Where `paused-repos.json` lives. Defaults to the personify home. */
  optOutDir?: string;
}

/** What handleEvent needs besides the request and store. */
export interface HandleDeps {
  engine?: EngineHandle | Promise<EngineHandle>;
  timeouts?: EngineTimeouts;
  log?: (msg: string) => void;
  notifier?: Notifier;
  /** Fire-and-forget API dogfooding. Never awaited, never throws. */
  dogfood?: Dogfood | null;
  /** Where `paused-repos.json` lives. Defaults to the personify home. */
  optOutDir?: string;
  /** The clock the daily digest goes by. */
  now?: () => Date;
}

class BodyTooLargeError extends Error {}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** normalize -> engine.handle(event, raw) -> HookAction, with a deadline. Fails open. */
async function decide(
  event: AgentEvent,
  req: EventRequest,
  deps: HandleDeps,
  store: Store | undefined,
  /** The caller escalates itself (Claude Code, where away mode may hold the action instead). */
  deferEscalation = false,
): Promise<HookAction> {
  const action = await runEngine(
    deps.engine ?? stubHandle,
    event,
    req.payload,
    req.nativeEvent,
    deps.timeouts ?? DEFAULT_TIMEOUTS,
    (reason) => deps.log?.(`engine ${reason} event=${req.nativeEvent} kind=${event.kind}`),
  );
  if (action.action === "escalate" && !deferEscalation) {
    // Inbox row is written synchronously; notifications run in the background.
    void escalate(action, event, store, { notifier: deps.notifier, log: deps.log }, { nativeEvent: req.nativeEvent, raw: req.payload });
  }
  return action;
}

/**
 * Cursor has no compact -> SessionStart path. preCompact sets a persisted flag;
 * the next postToolUse consumes it (exactly once) and injects re-anchoring context.
 */
async function handleCursor(req: EventRequest, store: Store | undefined, deps: HandleDeps): Promise<EventResponse> {
  const event = normalizeCursor(req.nativeEvent, req.payload);
  if (!event) return NOOP;
  if (isOptedOut(event.cwd, deps.optOutDir ?? personifyHome())) return NOOP; // allow, log nothing
  try {
    store?.insertEvent(event);
  } catch {
    // storage failure must not affect the response
  }
  try {
    if (store && event.kind === "pre_compact") store.setCompacted(event.sessionId, true);
  } catch {
    // flag failure must not affect the response
  }

  sessionEnded(event, store, deps);

  // Only postToolUse can carry additional_context; after* hooks cannot, so don't burn the flag.
  let consumed = false;
  try {
    if (store && event.kind === "post_tool" && req.nativeEvent === "postToolUse") {
      consumed = store.consumeCompacted(event.sessionId);
    }
  } catch {
    consumed = false;
  }
  const started = Date.now();
  if (!consumed) {
    const action = await decide(event, req, deps, store);
    const answer = await otherAgentPermission(event, req, action, store, deps, started);
    return formatCursor(req.nativeEvent, answer ?? action);
  }
  await otherAgentPermission(event, req, { action: "allow" }, store, deps, started);

  let out: EventResponse = NOOP;
  try {
    out = formatCursor(req.nativeEvent, {
      action: "inject",
      context: buildReinjectContext(event.sessionId, store!),
    });
  } catch {
    out = NOOP;
  }
  if (!out.stdout) {
    // Inject was not actually produced: restore the flag so it fires later.
    try {
      store!.setCompacted(event.sessionId, true);
    } catch {
      /* ignore */
    }
  }
  return out;
}

/** Codex: events are opt-out checked, stored and scored. The only thing ever said back is "allow" to a prompt. */
async function handleCodex(req: EventRequest, store: Store | undefined, deps: HandleDeps): Promise<EventResponse> {
  const event = normalizeCodex(req.nativeEvent, req.payload);
  if (!event) return NOOP;
  if (isOptedOut(event.cwd, deps.optOutDir ?? personifyHome())) return NOOP; // allow, log nothing
  try {
    store?.insertEvent(event);
  } catch {
    // storage failure must not affect the response
  }
  sessionEnded(event, store, deps);
  const started = Date.now();
  const action = await decide(event, req, deps, store);
  const answer = await otherAgentPermission(event, req, action, store, deps, started);
  return formatCodex(req.nativeEvent, answer ?? action);
}

const LOCAL_USER = "local"; // the CLI's USER_ID (cli/init.ts); the daemon store holds one user
/** Past this much time spent in the engine, skip the live decide so the hook stays within its deadline. */
const AUTO_BUDGET_MS = 2500;

/** The decision type when this permission prompt may be auto-answered, else null. */
export function autoCandidate(event: AgentEvent, payload: unknown, store: Store | undefined, deps: HandleDeps): string | null {
  try {
    if (!store || !deps.dogfood || event.kind !== "permission_request" || !event.tool) return null;
    if (event.tool.name === "AskUserQuestion") return null; // "allow" would not answer it
    const type = permissionType(event);
    const repo = repoFromCwd(event.cwd, event.repo).repo;
    // The experiment's off arm answers nothing for you.
    if (armFor(store, event.sessionId, repo) === "off") return null;
    if (!isOn(store, event.agent, type, repo)) return null;
    if (trustLevel(store, type, repo) === "always_me") return null;
    const p = payload as Record<string, unknown> | null;
    const raw = p && typeof p.tool_input === "object" && p.tool_input !== null ? (p.tool_input as Record<string, unknown>) : undefined;
    const redLines = store.getSettings(LOCAL_USER)?.redLines ?? [];
    // Your own agent settings say to ask about this one.
    if (askedFor(store, event.tool.name, raw ?? event.tool.input, repo)) return null;
    return neverAutoReason(event, type, redLines, raw) === null ? type : null;
  } catch {
    return null;
  }
}

/** A type that is only on "when very sure" answers just the scores your past answers back up. */
export function sureEnough(store: Store, dir: string | null, agent: AgentName, type: DecisionType): ((p: number) => boolean) | undefined {
  if (!isCapped(store, agent, type)) return undefined;
  const bins = dir ? reliability(readRecords(dir, agent), type) : [];
  return (p) => verySure(bins, p);
}

/** Did you turn this kind on, for this agent, here? */
export function isOn(store: Store, agent: AgentName, type: DecisionType, repo?: string): boolean {
  const modes = store.listBehaviourModes().filter((m) => m.name === permissionModeKey(agent, type));
  if (repo && modes.some((m) => m.repo === repo && m.mode === "auto")) return true;
  return agent === "claude_code" ? modeOf(store, type) === "auto" : modes.some((m) => m.repo === "" && m.mode === "auto");
}

/**
 * A Cursor or Codex prompt, through the same path as Claude Code's: answered "allow" when you turned
 * the kind on and it is sure, else watched. Returns the answer to send, or null to say nothing.
 * `action` is what the engine already decided: anything but "allow" means it is not yours to answer.
 */
async function otherAgentPermission(raw: AgentEvent, req: EventRequest, action: HookAction, store: Store | undefined, deps: HandleDeps, started: number): Promise<HookAction | null> {
  try {
    const tracker = deps.dogfood?.others?.[raw.agent];
    if (!tracker) return null;
    const c = canonicalPermission(raw, req.payload, req.nativeEvent);
    if (!c) return null;
    const { event, payload } = c;
    // A red-line hold or a block is not the user's "no": learn nothing from this prompt.
    if (event.kind === "permission_request" && action.action !== "allow") return null;
    const autoType = autoCandidate(event, payload, store, { ...deps, dogfood: tracker });
    if (autoType && Date.now() - started < AUTO_BUDGET_MS) {
      if (await tracker.answerPermission(event, payload, undefined, sureEnough(store!, tracker.logDir, raw.agent, autoType as DecisionType))) {
        deps.log?.(`auto-answered permission type=${autoType} agent=${raw.agent}`);
        noteAnswered(store!);
        logAnswered(store!, event);
        return { action: "answer", answer: "allow", decisionId: "auto" };
      }
      return null; // the live decide recorded the prompt; you answer it
    }
    // Sandboxed Cursor commands run without asking anyone, so they teach nothing.
    if (raw.agent === "cursor" && event.kind === "permission_request" && payload.permission_mode !== "default") return null;
    tracker.observe(event, payload, req.nativeEvent);
  } catch {
    deps.log?.(`permission path failed agent=${raw.agent}`);
  }
  return null;
}

/**
 * At session end: the session's log is written to the data folder, and the daily digest goes out if it is
 * evening. Then, and after your messages, a kind that became ready or paused is announced once.
 */
function sessionEnded(event: AgentEvent, store: Store | undefined, deps: HandleDeps): void {
  if (!store || (event.kind !== "session_end" && event.kind !== "prompt_submit")) return;
  const dir = deps.optOutDir ?? personifyHome();
  const notifier = deps.notifier ?? defaultNotifier;
  if (event.kind === "session_end") {
    endSession(store, dir, event.sessionId);
    dailyDigest(store, notifier, deps.now?.() ?? new Date());
    announceKinds(store, deps.dogfood?.logDir ?? dir, notifier, deps.now?.() ?? new Date());
  } else {
    // Off the hook's path: it never waits for this.
    setImmediate(() => announceKinds(store, deps.dogfood?.logDir ?? dir, notifier, deps.now?.() ?? new Date()));
  }
}

const NOTIFIED = "away_notified_for";

/** A message or an answer from you. Returns the away stretch it ends, if any. */
function userSpoke(store: Store | undefined, event: AgentEvent): Stretch | undefined {
  try {
    if (!store) return undefined;
    const answered = event.kind === "post_tool" && event.tool?.name === "AskUserQuestion" && !event.toolFailed;
    return event.kind === "prompt_submit" || answered ? noteUser(store, event.timestamp) : undefined;
  } catch {
    return undefined;
  }
}

function holdable(store: Store | undefined, event: AgentEvent): boolean {
  try {
    return !!store && store.getKv("away_mode") === "on" && awaySince(store, new Date(event.timestamp)) !== undefined;
  } catch {
    return false;
  }
}

/** The summary shown with your first message back, or undefined when nothing happened. */
function summaryFor(store: Store, deps: HandleDeps, stretch: Stretch): string | undefined {
  try {
    const s = awaySummary(store, deps.dogfood?.logDir ?? null, stretch.from, stretch.to);
    return isEmpty(s) ? undefined : ["Personify, while you were away:", ...renderAway(s, 8), "  Full list: personify report"].join("\n");
  } catch {
    return undefined;
  }
}

/** One desktop notification per away stretch, once the agent finishes or goes quiet. Best-effort. */
function notifyAway(store: Store | undefined, deps: HandleDeps, event: AgentEvent): void {
  try {
    if (!store || store.getSettings(LOCAL_USER)?.escalation.desktop === false) return;
    const since = awaySince(store, new Date(event.timestamp));
    if (!since || store.getKv(NOTIFIED) === since) return;
    const s = awaySummary(store, deps.dogfood?.logDir ?? null, since, event.timestamp);
    if (isEmpty(s)) return;
    store.setKv(NOTIFIED, since);
    void (deps.notifier ?? defaultNotifier).desktop("personify: while you were away", `${oneLine(s)} Run: personify report`).catch(() => undefined);
  } catch {
    deps.log?.("away: notification failed");
  }
}

/**
 * What you see on top of the answer: notes that a call arrived (for the status line, `watch` and the home
 * screen) and adds the session lines. The agent's side of the answer is untouched.
 */
function seenAndSaid(req: EventRequest, out: EventResponse, store: Store | undefined, deps: HandleDeps): EventResponse {
  try {
    if (!store) return out;
    const normalize = req.agent === "cursor" ? normalizeCursor : req.agent === "codex" ? normalizeCodex : normalizeClaudeCode;
    const event = normalize(req.nativeEvent, req.payload);
    if (!event) return out;
    const dir = deps.optOutDir ?? personifyHome();
    const now = deps.now?.() ?? new Date();
    if (isOptedOut(event.cwd, dir)) {
      store.setKv(HEARD, now.toISOString());
      return out;
    }
    const repo = repoFromCwd(event.cwd, event.repo).repo;
    noteCall(store, dir, { at: now.toISOString(), agent: event.agent, ...(repo ? { repo } : {}) }, event.sessionId, now);
    if (event.kind === "stop" || event.kind === "session_end") saveAudit(store, dir, event.sessionId, now);
    if (req.agent === "cursor") return out;
    const compacting = (req.payload as { source?: unknown } | null)?.source === "compact";
    const line = req.nativeEvent === "SessionStart" && !compacting ? startLine(store, dir) : req.nativeEvent === "Stop" ? endLine(store, dir, event.sessionId) : undefined;
    return withUserLine(req.nativeEvent, out, line);
  } catch {
    return out;
  }
}

/** Never throws; any failure yields an allow no-op. */
export async function handleEvent(
  req: EventRequest,
  store?: Store,
  deps: HandleDeps = {},
): Promise<EventResponse> {
  const out = await answer(req, store, deps);
  return req && typeof req.nativeEvent === "string" ? seenAndSaid(req, out, store, deps) : out;
}

async function answer(req: EventRequest, store: Store | undefined, deps: HandleDeps): Promise<EventResponse> {
  try {
    if (req && req.agent === "cursor" && typeof req.nativeEvent === "string") {
      return await handleCursor(req, store, deps);
    }
    if (req && req.agent === "codex" && typeof req.nativeEvent === "string") {
      return await handleCodex(req, store, deps);
    }
    if (!req || req.agent !== "claude_code" || typeof req.nativeEvent !== "string") return NOOP;
    const event = normalizeClaudeCode(req.nativeEvent, req.payload);
    if (!event) return NOOP;
    if (isOptedOut(event.cwd, deps.optOutDir ?? personifyHome())) return NOOP; // allow, log nothing
    try {
      store?.insertEvent(event);
    } catch {
      // storage failure must not affect the response
    }
    sessionEnded(event, store, deps);
    const ended = userSpoke(store, event);
    const back = ended && event.kind === "prompt_submit" ? summaryFor(store!, deps, ended) : undefined;
    const autoType = autoCandidate(event, req.payload, store, deps);
    // A prompt away mode will deny must not be observed: the denial is not your "no".
    const mayHold = (): boolean => holdable(store, event);
    try {
      if (!autoType && !(event.kind === "permission_request" && mayHold())) deps.dogfood?.observe(event, req.payload, req.nativeEvent); // sync, detached, fail-open
    } catch {
      // dogfooding must never affect the hook
    }
    const p = req.payload as Record<string, unknown> | null;
    const stopHookActive = p?.stop_hook_active === true;
    const started = Date.now();
    let action = await decide(event, req, deps, store, true);
    // A live decide records the prompt itself; otherwise it is observed below, once.
    let asked = false;
    if (autoType && deps.dogfood) {
      if (action.action === "allow" && Date.now() - started < AUTO_BUDGET_MS) {
        asked = true;
        if (await deps.dogfood.answerPermission(event, req.payload, undefined, sureEnough(store!, deps.dogfood.logDir, "claude_code", autoType as DecisionType))) {
          deps.log?.(`auto-answered permission type=${autoType}`);
          noteAnswered(store!);
          logAnswered(store!, event);
          notifyFirstAnswer(store!, deps.dogfood.logDir, event, deps.notifier ?? defaultNotifier, deps.log);
          return formatClaudeCode(req.nativeEvent, { action: "answer", answer: "allow", decisionId: "auto" });
        }
      }
    }
    const held = holdWhileAway(store, event, req.payload, action, userName);
    if (held) {
      action = held;
      if (asked) deps.dogfood?.discard?.(event);
    } else {
      // Shown as usual: still learn from it.
      if (autoType && !asked) deps.dogfood?.observe(event, req.payload, req.nativeEvent);
      if (action.action === "escalate") void escalate(action, event, store, { notifier: deps.notifier, log: deps.log }, { nativeEvent: req.nativeEvent, raw: req.payload });
    }
    if (back && action.action === "allow") action = { action: "inform", message: back };
    if ((event.kind === "stop" || event.kind === "notification") && action.action === "allow") notifyAway(store, deps, event);
    return formatClaudeCode(req.nativeEvent, action, { stopHookActive: stopHookActive && !(action.action === "deny" && action.allowLoop) });
  } catch {
    return NOOP;
  }
}

/**
 * After each permission-log record: an auto answer the user rejected or undid sends its type back
 * to shadow; a shadow record may make a type READY, and the user is told once. Never throws.
 */
export function onPermissionRecord(rec: PermissionRecord, dir: string | null, store: Store, notifier: Notifier, log?: (m: string) => void): void {
  try {
    notePermission(store, rec);
    if (!dir) return;
    const agent = rec.agent ?? "claude_code";
    if (rec.auto && rec.outcome !== "accepted") {
      const name = permissionModeKey(agent, rec.type);
      const repos = store.listBehaviourModes().filter((m) => m.name === name && m.mode === "auto");
      for (const m of repos) store.setBehaviourMode(name, m.repo, "shadow");
      if ((agent === "claude_code" && modeOf(store, rec.type) === "auto") || repos.length) {
        if (agent === "claude_code") setMode(store, rec.type, "shadow");
        clearOffer(dir, rec.type, agent);
        markPaused(store, "prompts", "you stopped or corrected an answer it gave for you");
        log?.(`auto paused type=${rec.type}`);
        announceKinds(store, dir, notifier);
      }
      return;
    }
    if (rec.live) return;
    const stillOff = (t: DecisionType): boolean => !isOn(store, agent, t);
    for (const s of takeNewOffers(dir, store, readRecords(dir, agent), (t) => gatesFor(trustLevel(store, t)), agent, stillOff)) {
      if (trustLevel(store, s.type) === "always_me") continue;
      log?.(`auto offer type=${s.type}`);
    }
    announceKinds(store, dir, notifier);
  } catch {
    log?.("auto: record hook failed");
  }
}

export function startServer(opts: StartServerOptions = {}): Server {
  const port = opts.port ?? Number(process.env.PERSONIFY_PORT ?? DEFAULT_PORT);
  let store: Store | undefined = opts.store;
  if (!store) {
    try {
      store = openStore(opts.dbPath);
    } catch {
      store = undefined; // run without persistence rather than fail
    }
  }

  const log = opts.log ?? (() => undefined);
  const engine: EngineHandle | Promise<EngineHandle> = opts.engine ?? loadEngine(store);
  const deps: HandleDeps = { engine, timeouts: opts.timeouts, log, notifier: opts.notifier, dogfood: opts.dogfood, optOutDir: opts.optOutDir };
  if (opts.dogfood && store) {
    const s = store;
    opts.dogfood.onPermissionRecord((rec) => onPermissionRecord(rec, opts.dogfood!.logDir, s, opts.notifier ?? defaultNotifier, log));
  }

  const server = createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/health") {
        const body: HealthResponse = { ok: true, version: VERSION, mode: "watch_only" };
        return send(res, 200, body);
      }
      if (req.method === "POST" && req.url === "/event") {
        let parsed: EventRequest;
        try {
          parsed = JSON.parse(await readBody(req)) as EventRequest;
        } catch (e) {
          if (e instanceof BodyTooLargeError) {
            res.writeHead(413, { "content-type": "application/json", connection: "close" });
            res.end(JSON.stringify({ error: "too large" }));
            return;
          }
          return send(res, 400, { error: "bad request" });
        }
        return send(res, 200, await handleEvent(parsed, store, deps));
      }
      send(res, 404, { error: "not found" });
    } catch {
      try {
        send(res, 500, { error: "internal" });
      } catch {
        /* ignore */
      }
    }
  });
  server.on("clientError", (_err, socket) => {
    socket.destroy();
  });
  server.on("close", () => {
    try {
      store?.close();
    } catch {
      /* ignore */
    }
  });
  // Bind to loopback only. Never expose this on the network.
  server.listen(port, "127.0.0.1");
  return server;
}

// realpath: `npm link` runs us through a symlink (e.g. /usr/local/bin/personify-*).
function isEntryPoint(): boolean {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}
const isEntry = isEntryPoint();
if (isEntry) {
  const stamp = (m: string) => {
    console.error(`${new Date().toISOString()} ${m}`);
    countError(personifyHome(), errorCodeOf(m));
  };
  const port = Number(process.env.PERSONIFY_PORT ?? DEFAULT_PORT);
  try {
    acquirePidfile();
  } catch (e) {
    stamp(`not starting: ${(e as Error).message}`);
    process.exit(1);
  }
  let store: Store | undefined;
  try {
    store = openStore();
  } catch {
    store = undefined;
  }
  const dogfood = loadDogfood({ log: stamp, store });
  const server = startServer({ port, log: stamp, store, dogfood });
  // Day 3 comes round whether or not an agent is running: look once an hour too.
  if (store) {
    const s = store;
    const tick = (): void => {
      try {
        if (!s.getSettings()) return; // `init` hasn't run
        ensureInstalled(s);
        announceKinds(s, dogfood?.logDir ?? personifyHome(), defaultNotifier);
      } catch {
        stamp("hourly check failed");
      }
    };
    setTimeout(tick, 5_000).unref();
    setInterval(tick, 3_600_000).unref();
    // A day after a change: did it hold up? Once an hour, only for what is due.
    const held = (): void => void checkDue(s);
    setTimeout(held, 30_000).unref();
    setInterval(held, 3_600_000).unref();
    // Sharing, only if you said yes. On its own timer, away from every hook; it never throws.
    const share = (): void => void shareTick(s, makeEnv());
    setTimeout(share, 60_000).unref();
    setInterval(share, 15 * 60_000).unref();
  }
  server.on("listening", () => stamp(`listening on 127.0.0.1:${port} pid=${process.pid}`));
  server.on("error", (e) => {
    stamp(`server error: ${(e as Error).message}`);
    removePidfile(process.pid);
    process.exit(1);
  });
  const shutdown = (sig: string) => {
    stamp(`${sig} received, shutting down`);
    removePidfile(process.pid);
    server.closeAllConnections();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("exit", () => removePidfile(process.pid));
}
