/**
 * Shadow decisions for the hook daemon: every permission prompt gets a local guess that is scored against what you did.
 *
 * On decision events it asks the local decider (domain "coding", shadow:true) (the answer is
 * logged and scored, never acted on), then reports the outcome when the user's next action shows
 * what actually happened (signal: implicit). Permission outcomes are also logged locally for
 * auto-answer promotion; for a type the user switched to auto, `answerPermission` makes a live
 * decide instead (see autoAnswer.ts).
 *
 *   permission request          noul   "Would she approve this command?"        accepted | rejected
 *   AskUserQuestion             choice declared options                          accepted(final) | edited | rejected
 *   Stop ending in a question   noul   "Would she answer yes ...?"               by the next message
 *   done-claim after changes    noul   "Would she accept this as done?"          by the next message
 *
 * Guarantees: `observe` returns synchronously and never throws (it never delays the hook); every API
 * call is detached and fails open; a circuit breaker stops calling a dead API; no text, paths or
 * repo names leave the machine (see dogfoodFeatures.ts); nothing is logged except generic counters.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, AgentName, DecisionType } from "../shared/schema.js";
import { MIN_HUMAN_MS } from "./agents.js";
import type { DecideRequest, DecideResponse, ReportOutcomeRequest, ReportOutcomeResponse } from "../shared/decision.js";
import {
  askDecision,
  doneDecision,
  DOGFOOD_DOMAIN,
  EDIT_TOOLS,
  endsInQuestion,
  permissionDecision,
  stopQuestionDecision,
  type SessionFacts,
} from "./dogfoodFeatures.js";
import { classifyReply, objectsToResult, parseAskAnswers } from "./dogfoodReplies.js";
import { describeUse, isCorrection } from "../ingest/decisions.js";
import { LocalDecider } from "./localDecider.js";
import { priorFromDecisions, priorFromLog, priorFromQuiz, type ActionPrior } from "./actionPrior.js";
import { OllamaScoringEngine, type ScoringEngine } from "./localScoring.js";
import { createLocalLlm, resolveLocalLlmConfig } from "../engine/localLlm.js";
import type { Store } from "./store.js";
import { repoFromCwd } from "../engine/repoScope.js";
import { appendRecord, permissionType, readRecords, type PermissionOutcome, type PermissionRecord } from "./autoAnswer.js";

/** Redacted description of a permission request ("Bash: git add"); the event's input is already sanitized. */
function whatOf(event: AgentEvent): string | undefined {
  if (!event.tool) return undefined;
  const w = describeUse({ id: event.id, name: event.tool.name, input: event.tool.input });
  return w.trim() ? w : undefined;
}

export interface DogfoodClient {
  decide(req: DecideRequest, opts?: { timeoutMs?: number }): Promise<DecideResponse>;
  reportOutcome(req: ReportOutcomeRequest, opts?: { timeoutMs?: number }): Promise<ReportOutcomeResponse>;
}

export interface DogfoodOptions {
  client: DogfoodClient;
  user: string;
  agent: string;
  /** Per-call timeout for the detached API calls. */
  timeoutMs?: number;
  now?: () => number;
  /** Generic diagnostics only (never payloads, prompts or state). */
  log?: (msg: string) => void;
  /**
   * Where permission outcomes are logged for auto-answer promotion (autoAnswer.ts), and a callback
   * for each record written. Omit to log nothing.
   */
  permissionLog?: { dir: string; onRecord?: (rec: PermissionRecord) => void };
  /**
   * Also guess questions and done claims here. The daemon turns this off: the engine does both
   * (engine/behaviour), and a second model call per stop would only slow it down.
   */
  permissionsOnly?: boolean;
  /** Which agent's prompts this tracker follows. Default Claude Code. */
  agentName?: AgentName;
}

const PENDING_TTL_MS = 30 * 60_000;
const MAX_SESSIONS = 50;
const MAX_PENDING = 20;
const BREAKER_FAILURES = 3;
const BREAKER_PAUSE_MS = 60_000;

/** auto_done: a permission the daemon answered for the user and whose tool ran; settled by the next prompt. */
type Kind = "permission" | "ask" | "stop_question" | "done" | "auto_done";

interface Pending {
  kind: Kind;
  tool?: string;
  at: number;
  resp: Promise<DecideResponse | null>;
  decisionId: Promise<string | null>;
  /** Permission prompts: decision type, and whether this was a live decide / answered for the user. */
  type?: DecisionType;
  live?: boolean;
  auto?: boolean;
  /** permission_mode of the prompt's payload. */
  mode?: string;
  /** Redacted description of the requested action. */
  what?: string;
  /** Repo name of a permission prompt, so trust can be earned per repo. */
  repo?: string;
  options?: Record<string, string[]>;
  texts?: Record<string, string>;
}

interface Session {
  files: Set<string>;
  editCalls: number;
  toolFailures: number;
  bashRuns: number;
  lastToolFailed: boolean;
  pending: Pending[];
  touched: number;
}

type Body = Omit<ReportOutcomeRequest, "decision_id" | "signal">;

/** Live decides block the permission prompt, so they get a short deadline. */
export const LIVE_TIMEOUT_MS = 1500;

const repoOf = (event: AgentEvent): { repo?: string } => {
  const repo = repoFromCwd(event.cwd, event.repo).repo;
  return repo ? { repo } : {};
};
const modeOf = (v: unknown): string | undefined => (typeof v === "string" && v ? v.slice(0, 24) : undefined);

const rec = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export class Dogfood {
  private readonly sessions = new Map<string, Session>();
  private failures = 0;
  private pausedUntil = 0;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  /** Counters for tests and diagnostics. */
  readonly stats = { decides: 0, reports: 0, failures: 0, skippedByBreaker: 0 };

  private recordListener?: (rec: PermissionRecord) => void;

  /** Called after each permission-log record is written (the daemon uses it for offers and pausing). */
  onPermissionRecord(fn: (rec: PermissionRecord) => void): void {
    this.recordListener = fn;
    for (const other of Object.values(this.others)) other.onPermissionRecord(fn);
  }

  /** Cursor and Codex: their own prior, calibration and pending prompts. */
  readonly others: Partial<Record<AgentName, Dogfood>> = {};

  get agentName(): AgentName {
    return this.o.agentName ?? "claude_code";
  }

  /** Where the permission log lives, or null when logging is off. */
  get logDir(): string | null {
    return this.o.permissionLog?.dir ?? null;
  }

  constructor(private readonly o: DogfoodOptions) {
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? 4000;
  }

  /** Never throws, never awaits: safe to call from the hook path. */
  observe(event: AgentEvent, payload: unknown, nativeEvent?: string): void {
    try {
      if (event.agent !== this.agentName) return;
      this.handle(event, rec(payload), nativeEvent);
    } catch {
      this.o.log?.("dogfood: observe error");
    }
  }

  /** Resolves when all detached work started so far has settled (tests). */
  async idle(): Promise<void> {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    await Promise.all([...this.sessions.values()].flatMap((s) => s.pending.map((p) => p.decisionId)));
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  }

  private session(id: string): Session {
    let s = this.sessions.get(id);
    if (!s) {
      if (this.sessions.size >= MAX_SESSIONS) {
        const oldest = [...this.sessions.entries()].sort((a, b) => a[1].touched - b[1].touched)[0];
        if (oldest) this.sessions.delete(oldest[0]);
      }
      s = { files: new Set(), editCalls: 0, toolFailures: 0, bashRuns: 0, lastToolFailed: false, pending: [], touched: 0 };
      this.sessions.set(id, s);
    }
    s.touched = this.now();
    s.pending = s.pending.filter((p) => this.now() - p.at < PENDING_TTL_MS);
    return s;
  }

  private facts(s: Session): SessionFacts {
    return { filesEdited: s.files.size, editCalls: s.editCalls, toolFailures: s.toolFailures, bashRuns: s.bashRuns, lastToolFailed: s.lastToolFailed };
  }

  private handle(event: AgentEvent, p: Record<string, unknown>, _native?: string): void {
    const s = this.session(event.sessionId);
    const mode = p.permission_mode;
    if (this.o.permissionsOnly && (event.kind === "pre_tool" || (event.kind === "stop" && p.stop_hook_active !== true))) {
      // The agent stopped without the tool running: the permission was refused. Nothing new to guess.
      if (event.kind === "stop") this.resolveWhere(s, (x) => x.kind === "permission", () => ({ outcome: "rejected" }), true);
      return;
    }

    switch (event.kind) {
      case "permission_request": {
        if (!event.tool || event.tool.name === "AskUserQuestion") return; // asks are keyed on pre_tool
        const f = permissionDecision(event, mode, this.facts(s));
        if (f) this.open(s, "permission", f, { tool: event.tool.name, type: permissionType(event), mode: modeOf(mode), what: whatOf(event), ...repoOf(event) });
        return;
      }
      case "pre_tool": {
        if (event.tool?.name !== "AskUserQuestion") return;
        const f = askDecision(event, mode);
        if (f) this.open(s, "ask", f, { tool: "AskUserQuestion", options: f.options, texts: f.texts });
        return;
      }
      case "post_tool": {
        this.afterTool(event, p, s);
        return;
      }
      case "prompt_submit": {
        this.afterPrompt(p.prompt, s);
        s.files.clear();
        s.editCalls = s.toolFailures = s.bashRuns = 0;
        s.lastToolFailed = false;
        return;
      }
      case "stop": {
        if (p.stop_hook_active === true) return;
        // The agent stopped without the tool ever running: the permission was refused.
        this.resolveWhere(s, (x) => x.kind === "permission" || x.kind === "ask", () => ({ outcome: "rejected" }), true);
        s.pending = s.pending.filter((x) => x.kind !== "stop_question" && x.kind !== "done");
        const msg = p.last_assistant_message;
        if (endsInQuestion(msg)) {
          this.open(s, "stop_question", stopQuestionDecision(event, msg, mode), {});
        } else if (s.files.size > 0 || s.editCalls > 0) {
          this.open(s, "done", doneDecision(event, msg, mode, this.facts(s)), {});
        }
        return;
      }
      default:
        return;
    }
  }

  /** Cursor runs some commands without asking anyone: those are not the user's yes. */
  private ranUnasked(pend: Pending, p: Record<string, unknown>): boolean {
    if (this.agentName !== "cursor" || pend.auto) return false;
    const ran = typeof p.duration_ms === "number" ? p.duration_ms : 0;
    return this.now() - pend.at - ran < MIN_HUMAN_MS;
  }

  private afterTool(event: AgentEvent, p: Record<string, unknown>, s: Session): void {
    const tool = event.tool;
    if (!tool) return;
    if (event.toolFailed) {
      s.toolFailures++;
      s.lastToolFailed = true;
    } else {
      s.lastToolFailed = false;
      if (EDIT_TOOLS.has(tool.name)) {
        s.editCalls++;
        const fp = tool.input.file_path ?? tool.input.path;
        s.files.add(typeof fp === "string" ? fp : `#${s.editCalls}`);
      }
      if (tool.name === "Bash") s.bashRuns++;
    }

    // A permission prompt is settled by the run of THAT action, not by any run of the same tool: when
    // the user refuses ("No, and tell Claude what to do differently") the agent carries on and may run a
    // different command of the same tool, which must not read as the refused one being approved.
    const what = whatOf(event);
    const idx = s.pending.findIndex((x) => x.tool === tool.name && (x.kind === "ask" || (x.kind === "permission" && x.what === what)));
    if (idx < 0) return;
    const [pend] = s.pending.splice(idx, 1);
    if (!pend) return;
    if (pend.kind === "permission" && !event.interrupted && this.ranUnasked(pend, p)) return;
    if (pend.kind === "permission") {
      // Older prompts for this tool that were never run, while a later one was asked and ran: the agent
      // moved past them, so the user refused them. (Answered-for-the-user ones will still run.)
      const skipped = s.pending.slice(0, idx).filter((x) => x.kind === "permission" && x.tool === tool.name && !x.auto);
      if (skipped.length) {
        s.pending = s.pending.filter((x) => !skipped.includes(x));
        for (const x of skipped) this.report(x, { outcome: "rejected", finals: { approve: false } });
      }
    }

    if (pend.kind === "permission" && pend.auto) {
      // Answered for the user: an interrupt undoes it; otherwise wait for the next prompt, which may
      // correct it, before calling it accepted.
      if (event.interrupted) this.report(pend, { outcome: "undone", finals: { approve: false } });
      else s.pending.push({ ...pend, kind: "auto_done", at: this.now() });
      return;
    }
    if (pend.kind === "permission") {
      // An interrupt is a rejection; a tool that ran (even if it then failed) was approved.
      this.report(pend, event.interrupted ? { outcome: "rejected", finals: { approve: false } } : { outcome: "accepted", finals: { approve: true } });
      return;
    }
    if (event.interrupted || event.toolFailed) {
      this.report(pend, { outcome: "rejected" });
      return;
    }
    const body = this.askOutcome(pend, p.tool_response);
    if (body) this.report(pend, body);
  }

  private askOutcome(pend: Pending, response: unknown): Body | null {
    const answers = parseAskAnswers(response);
    if (answers.length === 0) return null; // can't tell what she chose: report nothing rather than guess
    const keys = Object.keys(pend.options ?? {});
    const finals: Record<string, string> = {};
    keys.forEach((key, i) => {
      const text = pend.texts?.[key] ?? "";
      const hit = answers.find((a) => text && a.q === text) ?? (keys.length === 1 && answers.length === 1 ? answers[0] : answers[i]);
      const match = hit && pend.options?.[key]?.find((o) => o.toLowerCase() === hit.a.toLowerCase());
      if (match) finals[key] = match;
    });
    const matched = Object.keys(finals);
    if (matched.length === keys.length) return { outcome: "accepted", final: finals[keys[0]!], finals };
    return { outcome: "edited", ...(matched.length ? { finals } : {}) }; // she wrote her own answer
  }

  private afterPrompt(prompt: unknown, s: Session): void {
    // Answers given for the user: a correction in the next message undoes them.
    const corrected = typeof prompt === "string" && isCorrection(prompt);
    this.resolveWhere(s, (x) => x.kind === "auto_done", () => (corrected ? { outcome: "undone", finals: { approve: false } } : { outcome: "accepted", finals: { approve: true } }));
    // Permissions/asks still open when she types again never ran: refused.
    this.resolveWhere(s, (x) => x.kind === "permission" || x.kind === "ask", () => ({ outcome: "rejected" }), true);
    this.resolveWhere(
      s,
      (x) => x.kind === "stop_question",
      () => {
        const r = classifyReply(prompt);
        const outcome = r === "affirm" ? "accepted" : r === "negate" ? "rejected" : "edited";
        return { outcome, finals: { proceed: r === "affirm" } };
      },
    );
    this.resolveWhere(
      s,
      (x) => x.kind === "done",
      () => {
        const obj = objectsToResult(prompt);
        return { outcome: obj ? "rejected" : "accepted", finals: { done: !obj } };
      },
    );
  }

  private resolveWhere(s: Session, pred: (p: Pending) => boolean, body: () => Body, withPermissionFinals = false): void {
    const hit = s.pending.filter(pred);
    s.pending = s.pending.filter((p) => !pred(p));
    for (const p of hit) {
      const b = body();
      this.report(p, withPermissionFinals && p.kind === "permission" ? { ...b, finals: { approve: false } } : b);
    }
  }

  private open(
    s: Session,
    kind: Kind,
    f: { state: Record<string, unknown>; questions: DecideRequest["questions"] },
    extra: { tool?: string; type?: DecisionType; mode?: string; what?: string; repo?: string; options?: Record<string, string[]>; texts?: Record<string, string> },
    live?: { timeoutMs: number },
  ): Pending | null {
    if (this.now() < this.pausedUntil) {
      this.stats.skippedByBreaker++;
      return null;
    }
    if (s.pending.length >= MAX_PENDING) s.pending.shift();
    const req: DecideRequest = {
      user: this.o.user,
      agent: this.o.agent,
      domain: DOGFOOD_DOMAIN,
      state: f.state,
      questions: f.questions,
      shadow: !live,
    };
    this.stats.decides++;
    const resp = this.call(() => this.o.client.decide(req, { timeoutMs: live?.timeoutMs ?? this.timeoutMs }));
    const decisionId = resp.then((r) => (r && typeof r.decision_id === "string" ? r.decision_id : null));
    const pend: Pending = { kind, at: this.now(), resp, decisionId, ...extra, ...(live ? { live: true } : {}) };
    s.pending.push(pend);
    return pend;
  }

  /**
   * A live decide for a permission prompt whose type the user switched to auto. Resolves true only
   * when the API says act (the caller then answers "allow"); false on ask, any error or timeout, in
   * which case the prompt is shown as usual. Never throws. Opens the pending itself: don't also
   * call `observe` for this event.
   */
  async answerPermission(event: AgentEvent, payload: unknown, timeoutMs = LIVE_TIMEOUT_MS, allow?: (p: number) => boolean): Promise<boolean> {
    try {
      if (event.agent !== this.agentName || !event.tool || event.kind !== "permission_request") return false;
      if (event.tool.name === "AskUserQuestion") return false;
      const s = this.session(event.sessionId);
      const f = permissionDecision(event, rec(payload).permission_mode, this.facts(s));
      if (!f) return false;
      const pend = this.open(s, "permission", f, { tool: event.tool.name, type: permissionType(event), mode: modeOf(rec(payload).permission_mode), what: whatOf(event), ...repoOf(event) }, { timeoutMs });
      if (!pend) return false;
      const r = await pend.resp;
      let act = !!r && r.action === "act" && r.shadow === false;
      // "Very sure only": a score your past answers don't back up is shown to you, and counts as watched.
      const p = (r?.answers?.approve as { value?: unknown } | undefined)?.value;
      if (act && allow && !(typeof p === "number" && allow(p))) [act, pend.live] = [false, false];
      pend.auto = act;
      return act;
    } catch {
      this.o.log?.("dogfood: answerPermission error");
      return false;
    }
  }

  /**
   * Forget the open guess for a prompt that was held while the user was away: it never ran and they
   * never saw it, so nothing that happens next is their answer.
   */
  discard(event: AgentEvent): void {
    try {
      if (!event.tool) return;
      const s = this.session(event.sessionId);
      const what = whatOf(event);
      s.pending = s.pending.filter((p) => !(p.kind === "permission" && !p.auto && p.tool === event.tool!.name && p.what === what));
    } catch {
      this.o.log?.("dogfood: discard error");
    }
  }

  private report(p: Pending, body: Body): void {
    if (p.kind === "permission" || p.kind === "auto_done") this.logPermission(p, body.outcome);
    void p.decisionId.then(async (id) => {
      if (!id) return;
      this.stats.reports++;
      await this.call(() => this.o.client.reportOutcome({ decision_id: id, signal: "implicit", ...body }, { timeoutMs: this.timeoutMs }));
    });
  }

  /** One line in the permission log (type, tool name, P, threshold, outcome; no text). */
  private logPermission(p: Pending, outcome: Body["outcome"]): void {
    const lg = this.o.permissionLog;
    if (!lg || !p.type || !p.tool) return;
    if (outcome !== "accepted" && outcome !== "rejected" && outcome !== "undone") return;
    const ts = new Date(this.now()).toISOString();
    void p.resp.then((r) => {
      try {
        const a = r?.answers?.approve as { value?: unknown } | undefined;
        if (!r || typeof a?.value !== "number" || typeof r.threshold !== "number") return;
        const record: PermissionRecord = {
          ts, type: p.type!, tool: p.tool!.slice(0, 64), ...(p.what ? { what: p.what } : {}), p: a.value, threshold: r.threshold, ...((r as { held?: boolean }).held ? { held: true } : {}),
          outcome: outcome as PermissionOutcome, live: p.live === true, ...(p.auto ? { auto: true } : {}), ...(p.mode ? { mode: p.mode } : {}), ...(p.repo ? { repo: p.repo } : {}),
          ...(this.agentName !== "claude_code" ? { agent: this.agentName } : {}),
        };
        appendRecord(lg.dir, record);
        lg.onRecord?.(record);
        this.recordListener?.(record);
      } catch {
        this.o.log?.("dogfood: permission log write failed");
      }
    });
  }

  /** Runs one API call; resolves null on any failure and feeds the circuit breaker. */
  private async call<T>(fn: () => Promise<T>): Promise<T | null> {
    try {
      const r = await fn();
      this.failures = 0;
      return r;
    } catch {
      this.stats.failures++;
      if (++this.failures >= BREAKER_FAILURES) {
        this.pausedUntil = this.now() + BREAKER_PAUSE_MS;
        this.failures = 0;
      }
      this.o.log?.("dogfood: api call failed (failing open)");
      return null;
    }
  }
}

/**
 * Build the dogfood tracker. Given a daemon store, decisions are made locally by `LocalDecider` with a
 * model on this machine. Null = disabled.
 */
/** The shipped permission decision for one agent: its history prior, calibrator and rules. */
export function deciderFor(store: Store, dir: string, agentName: AgentName, engine: ScoringEngine): { client: LocalDecider; prior: ActionPrior } {
  // The user's own answers per action in this agent. Past history is Claude Code's, so only it starts with one.
  const prior = priorFromLog(readRecords(dir, agentName), agentName === "claude_code" ? priorFromQuiz(store.listLabels("quiz"), priorFromDecisions(store.listDecisions())) : undefined);
  const client = new LocalDecider({
    engine,
    store,
    prior,
    agent: agentName,
    rules: (type) => store.listRules({ activeOnly: true }).filter((r) => r.decisionType === type).map((r) => r.text),
  });
  return { client, prior };
}

export function loadDogfood(
  opts: {
    dir?: string;
    env?: NodeJS.ProcessEnv;
    log?: (m: string) => void;
    onRecord?: (rec: PermissionRecord) => void;
    store?: Store;
    /** Scoring engine for local decisions (tests inject a fake). Default: the local model from config. */
    engine?: ScoringEngine;
  } = {},
): Dogfood | null {
  const dir = opts.dir ?? (opts.env ?? process.env).PERSONIFY_HOME ?? join(homedir(), ".personify");
  try {
    if (!opts.store) return null;
    const store = opts.store;
    const engine = opts.engine ?? new OllamaScoringEngine(createLocalLlm(resolveLocalLlmConfig({ dir, env: opts.env })));
    const tracker = (agentName: AgentName): Dogfood => {
      const { client } = deciderFor(store, dir, agentName, engine);
      return new Dogfood({ client, user: "local", agent: `agt_${agentName}`, agentName, log: opts.log, permissionLog: { dir, onRecord: opts.onRecord }, permissionsOnly: true });
    };
    const claude = tracker("claude_code");
    claude.others.cursor = tracker("cursor");
    claude.others.codex = tracker("codex");
    return claude;
  } catch {
    return null;
  }
}
