/**
 * Engine entrypoint for Track B: `handle(event, raw)` → HookAction.
 *
 * Routing:
 *  - credential red line (needs the RAW tool input) → escalate
 *  - session_start (any source)                     → inject render()
 *  - stop                                           → your question answered, or the done check
 *  - prompt_submit                                  → capture the task goal, label open guesses
 *  - pre_tool                                       → AskUserQuestion, or work you'd reject
 *  - post_tool                                      → learn the answer to a question
 *  - everything else                                → allow
 *
 * Every new behaviour (done check, answering, catching work) scores in shadow and acts only when the
 * user turned it on after it was READY (behaviour/ledger.ts), and only for Claude Code.
 *
 * Fails open: any error, timeout or missing model yields { action: "allow" }. Shadow scoring runs in
 * the background so it never delays the hook; call `flushShadow()` to await it (tests, shutdown).
 */
import type { AgentEvent, BehaviourKind, BehaviourRecord, DecisionType, HookAction } from "../shared/schema.js";
import { openStore, type Store } from "../daemon/store.js";
import { redactSummary } from "../ingest/decisions.js";
import type { LlmClient } from "./llm.js";
import { localLlmFromConfig, userName } from "./localLlm.js";
import { credentialEscalation } from "./gate.js";
import { renderContext } from "./contextKeeper.js";
import { repoFromCwd, type RepoInfo } from "./repoScope.js";
import { captureGoal, splitGoal, taskIdFor } from "./taskGoal.js";
import { doneCheck } from "./stopCheck.js";
import { labelSession, recordShadow, scoreShadow, shadowId, type ScoreOverride, type ShadowFeatures, type ShadowScore } from "./shadow.js";
import { selectActiveRules } from "./doneCheck.js";
import { sessionActivity } from "./activity.js";
import { neverAutoReason, permissionType } from "../daemon/autoAnswer.js";
import { OllamaScoringEngine, type ScoringEngine } from "../daemon/localScoring.js";
import { behaviourKey } from "./behaviour/keys.js";
import { behaviourMode, calibrate, saveScore, settle, thresholdFor } from "./behaviour/ledger.js";
import { labelAskAnswer, labelOnPrompt } from "./behaviour/label.js";
import { doneReason, doneReasonRules } from "./behaviour/done.js";
import { changedPath, changesSomething, describeChange, objectionCategory, objectionReason, objectionRules, userRewrites } from "./behaviour/objection.js";
import { rewriteNote } from "../ingest/rewrites.js";
import { answerReason, neverAnswerReason, pastAnswers, questionCategory, questionFromText, questionsFromTool, scoreQuestion, type AgentQuestion } from "./behaviour/question.js";
import { recordTurnFeedback, stampAgentFiles } from "./turnFeedback.js";
import { consult } from "../v3/consult.js";
import { armFor } from "../v3/experiment.js";
import { labelWork, markSentBack, markSuggested, openWork, type WorkStop } from "./behaviour/workLive.js";
import { suggests } from "../v3/autonomy.js";
import { trustLevel } from "../daemon/trust.js";
import { clip } from "../ui/style.js";

export interface EngineDeps {
  store: Store;
  /** Enables scoring with the model on this machine. Omit to log features only. */
  llm?: LlmClient;
  /** Max concurrent background scoring calls (default 4); extra events are logged unscored. */
  maxInFlight?: number;
  /** How long an acting behaviour may wait for the model before the hook allows (default 3000ms). */
  deadlineMs?: number;
  /** What agents are told to call the user. Default: from config, else "the user". */
  name?: string;
  /** Scores multiple-choice questions (tests). Default: the same local model as `llm`. */
  scoring?: ScoringEngine;
  /** Set for a session in the experiment's off arm: nothing is suggested either. */
  off?: boolean;
}

const ALLOW: HookAction = { action: "allow" };
let deps: EngineDeps | undefined;
let defaulted = false;
const inFlight = new Set<Promise<unknown>>();

export function configureEngine(d: EngineDeps | undefined): void {
  deps = d;
  defaulted = d !== undefined;
}

function getDeps(): EngineDeps | undefined {
  if (deps || defaulted) return deps;
  defaulted = true;
  try {
    let llm: LlmClient | undefined;
    try {
      llm = localLlmFromConfig(); // a model on this machine; env var, else the config file, else Ollama defaults
    } catch {
      llm = undefined;
    }
    deps = { store: openStore(), ...(llm ? { llm } : {}) };
  } catch {
    deps = undefined;
  }
  return deps;
}

export async function flushShadow(): Promise<void> {
  while (inFlight.size) await Promise.allSettled([...inFlight]);
}

function track<T>(p: Promise<T>): Promise<T> {
  const q = p.finally(() => inFlight.delete(q));
  q.catch(() => undefined);
  inFlight.add(q);
  return p;
}

/** The result, or undefined once the deadline passes. The work carries on and is still recorded. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p.catch(() => undefined), new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The raw (unsanitized) tool input: Claude Code's tool_input, or Cursor-style command/path fields. */
function rawToolInput(raw: unknown): Record<string, unknown> | undefined {
  if (!isObj(raw)) return undefined;
  if (isObj(raw.tool_input)) return raw.tool_input;
  const out: Record<string, unknown> = {};
  for (const k of ["command", "file_path", "path", "url", "input"]) if (raw[k] !== undefined) out[k] = raw[k];
  return Object.keys(out).length ? out : undefined;
}

function features(d: EngineDeps, event: AgentEvent, extra: Partial<ShadowFeatures> = {}): ShadowFeatures {
  return {
    activeRules: selectActiveRules(d.store.listRules({ activeOnly: true }), event.repo, 8).length,
    hasGoal: d.store.getTask(taskIdFor(event.sessionId)) !== undefined,
    ...extra,
  };
}

/** Log the event, and score it with the model unless there's none, it's a red line, or we're busy. */
function shadow(
  d: EngineDeps,
  event: AgentEvent,
  f: ShadowFeatures,
  agentSummary?: string,
  opts: { over?: ScoreOverride; score?: boolean; force?: boolean } = {},
): Promise<ShadowScore | undefined> {
  const none = Promise.resolve(undefined);
  try {
    recordShadow(d.store, event, f);
  } catch {
    return none;
  }
  if (!d.llm || f.redLine || opts.score === false) return none;
  if (!opts.force && inFlight.size >= (d.maxInFlight ?? 4)) return none;
  return track(scoreShadow({ store: d.store, llm: d.llm }, event, f, agentSummary, opts.over));
}

/** On to suggest only: a one-line correction or a note to you. Claude Code, never the off arm. */
function suggesting(d: EngineDeps, event: AgentEvent, key: string, category: DecisionType): boolean {
  return !d.off && event.agent === "claude_code" && suggests(d.store, key) && trustLevel(d.store, category, event.repo) !== "always_me";
}

const quoted = (name: string, rule: string | undefined): string => (rule ? `${name}'s rule: "${clip(redactSummary(rule, 120), 120)}".` : `${name} would likely object.`);

/** A fresh, unscored guess in the behaviour log. */
function open(
  d: EngineDeps,
  event: AgentEvent,
  input: Record<string, unknown>,
  behaviour: BehaviourKind,
  category: DecisionType,
  extra: Partial<BehaviourRecord> = {},
  suffix = "",
): { record: BehaviourRecord; on: boolean } {
  const mode = behaviourMode(d.store, behaviourKey(behaviour, category), event.repo);
  const record: BehaviourRecord = {
    id: `bh:${event.id}${suffix}`,
    behaviour,
    category,
    ...(event.repo ? { repo: event.repo } : {}),
    sessionId: event.sessionId,
    ts: event.timestamp,
    outcome: "pending",
    threshold: thresholdFor(d.store),
    live: mode === "auto",
    ...(typeof input.permission_mode === "string" ? { mode: input.permission_mode.slice(0, 24) } : {}),
    ...extra,
  };
  d.store.upsertBehaviour(record);
  return { record, on: mode === "auto" && event.agent === "claude_code" };
}

/** Calibrate a raw score and store it on the record. */
async function scored(d: EngineDeps, r: BehaviourRecord, raw: number, patch: Partial<BehaviourRecord> = {}): Promise<number> {
  const p = await calibrate(d.store, r.behaviour, r.category, raw);
  saveScore(d.store, r.id, { raw, p, ...patch });
  return p;
}

const acted = (d: EngineDeps, id: string, reason: string): void => void saveScore(d.store, id, { auto: true, reason });
const alreadyActed = (d: EngineDeps, sessionId: string, behaviour: BehaviourKind): BehaviourRecord[] =>
  d.store.listBehaviour({ sessionId, behaviour }).filter((r) => r.auto && r.outcome === "pending");
const name = (d: EngineDeps): string => d.name ?? userName();

// ─── the work itself ───────────────────────────────────────────────────

function workStop(d: EngineDeps, event: AgentEvent, input: Record<string, unknown>, info: RepoInfo, isAsk: boolean): WorkStop | null {
  try {
    const engine = d.scoring ?? (d.llm ? new OllamaScoringEngine(d.llm) : undefined);
    const work = openWork(d.store, event, input, info.root, engine, name(d), isAsk, d.off === true);
    if (work) void track(work.verdict.catch(() => undefined));
    return work;
  } catch {
    return null;
  }
}

/** One block per stop: the work check's reason joins whatever the done check already says. */
async function withWork(d: EngineDeps, action: HookAction, work: WorkStop | null): Promise<HookAction> {
  if (!work?.mayAct) return action;
  const reason = await within(work.verdict, d.deadlineMs ?? 3000);
  if (!reason) return action;
  if (work.suggest) {
    if (action.action !== "allow") return action;
    markSuggested(d.store, work.record.id);
    return { action: "inform", message: reason };
  }
  markSentBack(d.store, work.record.id, reason);
  return { action: "deny", reason: action.action === "deny" ? `${action.reason}\n\n${reason}` : reason };
}

// ─── done check ────────────────────────────────────────────────────────

async function onDoneClaim(d: EngineDeps, event: AgentEvent, input: Record<string, unknown>, info: RepoInfo, summary: string | undefined): Promise<HookAction> {
  const stopHookActive = input.stop_hook_active === true;
  const checklist = doneCheck(d.store, event, stopHookActive, info);
  const act = sessionActivity(d.store, event.sessionId);
  const f = features(d, event, { stopHookActive, blocked: checklist.action === "deny", isAsk: false });
  // Nothing was done this turn: there is no result to object to.
  if (!act.edited && !act.ranCommand) {
    void shadow(d, event, f, summary, { score: false });
    return checklist;
  }
  // Only the latest claim of a turn is judged by the user's next message.
  for (const r of d.store.listBehaviour({ sessionId: event.sessionId, behaviour: "done" })) {
    if (r.outcome === "pending" && !r.auto) settle(d.store, r.id, "noise");
  }
  const blockedThisTurn = alreadyActed(d, event.sessionId, "done").length > 0;
  const { record, on } = open(d, event, input, "done", "done_ness");
  const suggest = !on && !stopHookActive && suggesting(d, event, "done_ness", "done_ness");
  const mayAct = (on && !stopHookActive && !blockedThisTurn) || suggest;
  const result = shadow(d, event, f, summary, { force: mayAct });
  const judged = track(result.then(async (s) => (s ? { p: await scored(d, record, s.pObject, { ruleIds: s.ruleIds }), ruleIds: s.ruleIds } : undefined)));
  if (!mayAct) return checklist;

  const verdict = await within(judged, d.deadlineMs ?? 3000);
  if (!verdict || verdict.p < record.threshold) return checklist;
  const goal = splitGoal(d.store.getTask(taskIdFor(event.sessionId))?.goal ?? "").goal;
  const rules = doneReasonRules(d.store, event.repo, info.root, goal, act.editedPaths, verdict.ruleIds);
  if (rules.length === 0) return checklist; // nothing of the user's to point at
  if (suggest) {
    if (checklist.action !== "allow") return checklist;
    // What you do next is shaped by the note, so this one isn't scored.
    saveScore(d.store, record.id, { live: true });
    return { action: "inform", message: `Personify (suggestion): this may not be finished. ${quoted(name(d), rules[0]!.text)}` };
  }
  const reason = doneReason(name(d), rules);
  acted(d, record.id, reason);
  return { action: "deny", reason };
}

// ─── questions ─────────────────────────────────────────────────────────

/** Put a question the user still has to answer in the inbox. No notification: they see it in the agent. */
function toInbox(d: EngineDeps, event: AgentEvent, id: string, q: AgentQuestion): void {
  d.store.insertInbox({
    id,
    decisionId: id,
    sessionId: event.sessionId,
    agent: event.agent,
    ...(event.repo ? { repo: event.repo } : {}),
    question: redactSummary(q.text, 200),
    status: "open",
    createdAt: event.timestamp,
    kind: "question",
  });
}

/**
 * Score every question; answer only if every one may be answered, is on, and is confident enough.
 * Returns the reason to send the agent, or undefined to leave it to the user.
 */
async function onQuestions(d: EngineDeps, event: AgentEvent, input: Record<string, unknown>, questions: AgentQuestion[], mayBlock: boolean): Promise<string | undefined> {
  if (questions.length === 0) return undefined;
  const redLines = d.store.getSettings()?.redLines ?? [];
  const engine = d.scoring ?? (d.llm ? new OllamaScoringEngine(d.llm) : undefined);
  const asked = new Set(alreadyActed(d, event.sessionId, "question").map((r) => r.question));
  const past = pastAnswers(d.store);
  const rules = selectActiveRules(d.store.listRules({ activeOnly: true }), event.repo, 8);

  const opened = questions.map((q, i) => {
    const category = questionCategory(q);
    const text = redactSummary(q.text, 160);
    // The agent asking again what Personify just answered goes to the user.
    if (category === "destructive" || neverAnswerReason(q, redLines) || asked.has(text)) return { q, id: `bh:${event.id}:q${i}` };
    const { record, on } = open(d, event, input, "question", category, { question: text, options: q.options }, `:q${i}`);
    const verdict = engine
      ? track(
          scoreQuestion(engine, q, category, event.repo, past, rules).then(async (s) => ({
            ...s,
            p: await scored(d, record, s.raw, { choice: s.choice, ...(s.evidence ? { evidence: s.evidence } : {}) }),
          })),
        )
      : undefined;
    return { q, id: record.id, record, on, verdict };
  });

  const eligible = mayBlock && opened.every((o) => o.on && o.verdict && !o.q.multiSelect);
  if (eligible) {
    const verdicts = await within(Promise.all(opened.map((o) => o.verdict!)), d.deadlineMs ?? 3000);
    if (verdicts && verdicts.every((v, i) => v.p >= opened[i]!.record!.threshold && v.n >= 1)) {
      const reason = answerReason(name(d), verdicts.map((v, i) => ({ question: opened[i]!.q.text, choice: v.choice, evidence: v.evidence })));
      for (const o of opened) acted(d, o.id, reason);
      return reason;
    }
  }
  for (const o of opened) toInbox(d, event, o.id, o.q);
  return undefined;
}

// ─── work you'd reject ─────────────────────────────────────────────────

async function onChange(d: EngineDeps, event: AgentEvent, raw: unknown, info: RepoInfo): Promise<HookAction> {
  const input = isObj(raw) ? raw : {};
  const tool = event.tool!;
  const f = features(d, event);
  const redLines = d.store.getSettings()?.redLines ?? [];
  // Red lines, credentials and destructive actions are the user's own call, handled elsewhere.
  if (!changesSomething(tool.name, tool.input) || neverAutoReason(event, permissionType(event), redLines, rawToolInput(raw))) {
    void shadow(d, event, f);
    return ALLOW;
  }
  const category = objectionCategory(tool.name, tool.input);
  const what = describeChange(event);
  const repeated = alreadyActed(d, event.sessionId, "objection").some((r) => r.what === what);
  const { record, on } = open(d, event, input, "objection", category, { what });
  const suggest = !on && !repeated && suggesting(d, event, behaviourKey("objection", category), category);
  const mayAct = (on && !repeated) || suggest; // never the same block twice: if the agent insists, the user sees it
  const rules = selectActiveRules(d.store.listRules({ activeOnly: true }).filter((r) => r.decisionType === category), event.repo, 8);
  const path = changedPath(event);
  const times = path ? userRewrites(d.store, event.repo, path) : 0;
  const note = times >= 2 ? rewriteNote(path!, times) : undefined;
  if (note) saveScore(d.store, record.id, { evidence: note });
  const result = shadow(d, event, f, undefined, { over: { proposed: what, rules, ...(note ? { note } : {}) }, force: mayAct });
  const judged = track(result.then(async (s) => (s ? { p: await scored(d, record, s.pObject, { ruleIds: s.ruleIds }), ruleIds: s.ruleIds } : undefined)));
  if (!mayAct) return ALLOW;

  const verdict = await within(judged, d.deadlineMs ?? 3000);
  if (!verdict || verdict.p < record.threshold) return ALLOW;
  const cited = objectionRules(d.store, category, event.repo, info.root, verdict.ruleIds);
  if (cited.length === 0) return ALLOW;
  if (suggest) {
    saveScore(d.store, record.id, { live: true });
    return { action: "inject", context: `Personify (suggestion): check this before going on. ${quoted(name(d), cited[0]!.text)}`, v3: true };
  }
  const reason = objectionReason(name(d), cited, note);
  acted(d, record.id, reason);
  return { action: "deny", reason };
}

async function handleCore(rawEvent: AgentEvent, raw: unknown, off = false): Promise<HookAction> {
  try {
    // Repo = git root of the event's cwd (a subdirectory of a repo is that repo).
    const info = repoFromCwd(rawEvent.cwd, rawEvent.repo);
    const event: AgentEvent = info.repo ? { ...rawEvent, repo: info.repo } : rawEvent;
    let d = getDeps();
    // The experiment's off arm: with nothing switched on, every behaviour only watches.
    if (d && off) d = { ...d, off: true, store: { ...d.store, listBehaviourModes: () => [] } };
    // Idempotent (same event id): keeps the activity log complete even if the caller didn't store it.
    if (d && (event.kind === "pre_tool" || event.kind === "file_edit" || event.kind === "prompt_submit")) {
      try {
        d.store.insertEvent(event);
      } catch {
        /* storage must not affect the answer */
      }
    }
    const input = isObj(raw) ? raw : {};

    // 1. Credential red line: needs the raw tool input (the normalized event is sanitized).
    if ((event.kind === "pre_tool" || event.kind === "permission_request") && event.tool) {
      const hit = credentialEscalation({ tool: event.tool.name, input: rawToolInput(raw) });
      if (hit) {
        if (d) void shadow(d, event, features(d, event, { redLine: hit.rule }));
        return {
          action: "escalate",
          question: redactSummary(`Personify: held ${event.tool.name} reading a credential or keychain (${hit.rule}): it's one of the user's red lines. Ask them before running it.`, 200),
          decisionId: shadowId(event.id),
        };
      }
    }
    if (!d) return ALLOW;

    switch (event.kind) {
      case "session_start": {
        const context = renderContext(d.store, event.sessionId, event.repo, info.root);
        return context ? { action: "inject", context } : ALLOW;
      }
      case "prompt_submit": {
        labelSession(d.store, event.sessionId, input.prompt);
        // Bookkeeping must never cost the goal capture.
        try {
          const rewritten = recordTurnFeedback(d.store, event, input.prompt, info.root);
          labelOnPrompt(d.store, event.sessionId, input.prompt, rewritten);
          labelWork(d.store, event.sessionId, input.prompt, rewritten);
        } catch {
          /* labels are best-effort */
        }
        captureGoal(d.store, event, input.prompt);
        return ALLOW;
      }
      case "stop": {
        const msg = typeof input.last_assistant_message === "string" ? input.last_assistant_message : undefined;
        try {
          stampAgentFiles(d.store, event, info.root);
        } catch {
          /* capture is best-effort */
        }
        // A stop that is the agent asking the user something is not a done claim.
        const isAsk = msg !== undefined && /\?[\s"'`)\]*_]*$/.test(msg.trimEnd());
        const summary = msg === undefined ? undefined : redactSummary(msg, 400);
        const work = workStop(d, event, input, info, isAsk);
        if (!isAsk) return await withWork(d, await onDoneClaim(d, event, input, info, summary), work);
        const stopHookActive = input.stop_hook_active === true;
        void shadow(d, event, features(d, event, { stopHookActive, blocked: false, isAsk }), summary, { score: false });
        const q = questionFromText(msg!);
        const reason = await onQuestions(d, event, input, q ? [q] : [], !stopHookActive && event.agent === "claude_code");
        return reason ? { action: "deny", reason } : ALLOW;
      }
      case "pre_tool": {
        if (event.tool?.name === "AskUserQuestion") {
          const questions = questionsFromTool(rawToolInput(raw));
          void shadow(d, event, features(d, event), undefined, { score: false });
          const reason = await onQuestions(d, event, input, questions, event.agent === "claude_code");
          return reason ? { action: "deny", reason } : ALLOW;
        }
        if (event.tool) return await onChange(d, event, raw, info);
        void shadow(d, event, features(d, event));
        return ALLOW;
      }
      case "post_tool": {
        if (event.tool?.name === "AskUserQuestion" && !event.toolFailed) labelAskAnswer(d.store, event.sessionId, input.tool_response);
        // Interrupting a change is the clearest objection there is.
        if (event.interrupted) {
          const last = d.store.listBehaviour({ sessionId: event.sessionId, behaviour: "objection" }).filter((r) => r.outcome === "pending").pop();
          if (last) settle(d.store, last.id, last.auto ? "undone" : "accepted");
        }
        return ALLOW;
      }
      default:
        return ALLOW;
    }
  } catch {
    return ALLOW;
  }
}

/**
 * Every hook event: the engine's own checks first (red lines, done check, questions, work you'd reject),
 * then the v3 consult, which asks the decision model and may add a steer, an up-front question batch,
 * a pre-review, or an ask. It never weakens what the engine decided. Fails open.
 */
export async function handle(rawEvent: AgentEvent, raw: unknown): Promise<HookAction> {
  let off = false;
  try {
    const d = getDeps();
    if (d) off = armFor(d.store, rawEvent.sessionId, repoFromCwd(rawEvent.cwd, rawEvent.repo).repo) === "off";
  } catch {
    /* on */
  }
  const existing = await handleCore(rawEvent, raw, off);
  try {
    const d = getDeps();
    if (!d) return existing;
    const info = repoFromCwd(rawEvent.cwd, rawEvent.repo);
    const event: AgentEvent = info.repo ? { ...rawEvent, repo: info.repo } : rawEvent;
    const scoring = d.scoring ?? (d.llm ? new OllamaScoringEngine(d.llm) : undefined);
    return await consult({ store: d.store, ...(scoring ? { scoring } : {}), name: name(d) }, { event, raw, info, existing });
  } catch {
    return existing;
  }
}
