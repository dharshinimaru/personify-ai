/**
 * The consult layer: every hook event asks the decision model, and what comes back is one of four things.
 *
 *   proceed  silent
 *   steer    one line to the agent through its context channel ("you've pushed back on 3 of 4 changes like this"),
 *            only for kinds that earned it; otherwise recorded as "would have steered"
 *   ask      route to the user (the agent's own prompt), only for kinds that earned it; otherwise recorded as shadow
 *   hold     a red line. Always.
 *
 * Every call is logged (v3_decisions, source "live"); the user's next message labels it. With the
 * experiment's "off" arm everything is computed and logged but nothing is sent.
 *
 * Speed: the fast path is the model's history prior and calibrator (src/v3/model.ts), no I/O beyond one
 * kv read and one row write. The local model runs only when the fast path is unsure and its weight is
 * above zero; PostToolUse never waits for it.
 */
import { performance } from "node:perf_hooks";
import { describe, noteAnswer, situationOf, track } from "../persona/capture.js";
import { factsOf } from "../persona/conditions.js";
import { noteCorrection, setPending } from "../persona/reason.js";
import { noteTouched } from "../persona/later.js";
import { withPersonOption } from "../persona/situation.js";
import { redLineHit } from "../daemon/autoAnswer.js";
import { parsePatch } from "../daemon/normalize/applyPatch.js";
import type { ScoringEngine } from "../daemon/localScoring.js";
import type { Store } from "../daemon/store.js";
import { isReadOnlyBash } from "../engine/activity.js";
import { selectInjectableRules } from "../engine/doneCheck.js";
import { consented } from "../engine/turnFeedback.js";
import { snapshot } from "../ingest/gitTurns.js";
import { repoFromCwd, scopeContext, type RepoInfo } from "../engine/repoScope.js";
import { splitGoal, taskIdFor } from "../engine/taskGoal.js";
import { redactSummary } from "../ingest/decisions.js";
import { relPath } from "../ingest/episodes.js";
import type { AgentEvent, HookAction, Rule } from "../shared/schema.js";
import { armFor } from "./experiment.js";
import { recordLatency } from "./latency.js";
import { localP } from "./local.js";
import { addRecord, buildModel, evidenceCount, predict, type Prediction, type V3Model } from "./model.js";
import { labelPending } from "./label.js";
import { judgeInstruction } from "./instruction.js";
import { REVIEW_STAMP } from "./review.js";
import { overrideLast, saysOverride } from "./override.js";
import { hasTodo, preReview } from "./prereview.js";
import { breaks, explicitAllowances, explicitProhibitions, FORBIDDEN_TEXT } from "./explicit.js";
import { preflight } from "./preflight.js";
import { loadRecords, SOURCE_WEIGHT, type V3Outcome, type V3Record } from "./record.js";
import { loadSession, mayPlainSteer, noteSteer, saveSession, type SessionState } from "./session.js";
import { DECISION_KINDS, KIND_LABEL, kindOf, kindOfAction, type DecisionKind } from "./taxonomy.js";
import { earned, kindAsType } from "./trust.js";
import { suggestsKind } from "./autonomy.js";
import { HABIT, labelOfKind, plural } from "../ui/words.js";

export interface ConsultDeps {
  store: Store;
  scoring?: ScoringEngine;
  /** What agents call the user. */
  name?: string;
  /** How long the model path may take on a blocking event. */
  modelMs?: number;
}

/**
 * Re-anchor the agent on the goal and the top preferences every this many tool calls. 25 is the 75th
 * percentile of tool calls per turn in the founder's history (143 turns: median 8, p75 25, p90 61), so
 * three turns in four never see a re-anchor and only long runs do. The history showed no rise in
 * push-back with turn length (too few long turns to say), so this is a cost choice, not a measured optimum.
 */
export const DRIFT_EVERY = 25;
export const MODEL_DEADLINE_MS = 600;
/** Kinds where an unsure model should ask rather than quietly proceed. */
export const ASK_WHEN_UNSURE: ReadonlySet<DecisionKind> = new Set(["risk", "dependency", "git", "scope", "ask_or_proceed"]);

const ROUTINE = new Set(["Read", "Grep", "Glob", "LS", "NotebookRead", "TodoWrite", "TodoRead", "WebSearch", "WebFetch", "BashOutput", "KillShell", "ToolSearch", "Skill"]);
const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "apply_patch"]);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

// ─── the model, cached per store ────────────────────────────────────

const models = new WeakMap<Store, { model: V3Model; stamp: string; added: number }>();
const REFIT_AFTER = 200;

export function modelFor(store: Store): V3Model {
  const hit = models.get(store);
  // A review (another process) bumps the stamp: rebuild, so the correction counts at once.
  const stamp = store.getKv(REVIEW_STAMP) ?? "";
  if (hit && hit.added < REFIT_AFTER && hit.stamp === stamp) return hit.model;
  const blend = Number(store.getKv("v3_blend") ?? 0);
  const model = buildModel(loadRecords(store), { blend: Number.isFinite(blend) ? blend : 0 });
  models.set(store, { model, stamp, added: 0 });
  return model;
}

/** A freshly labelled record joins the pool at once; calibrators refit after REFIT_AFTER of them. */
export function learn(store: Store, r: V3Record): void {
  const hit = models.get(store);
  if (!hit) return;
  addRecord(hit.model, r);
  hit.added++;
}

/** Forget the cached model (after a review recalibrates a kind). */
export const refresh = (store: Store): void => void models.delete(store);

// ─── what the agent is doing ────────────────────────────────────────

export interface Action {
  kind: DecisionKind;
  /** Redacted one-liner. */
  context: string;
  routine: boolean;
}

export function actionOf(event: AgentEvent, patch?: string): Action {
  const t = event.tool;
  if (!t) return { kind: "approach", context: "", routine: true };
  const path = str(t.input.file_path) || str(t.input.path) || str(t.input.notebook_path);
  const rel = path ? relPath(path, event.cwd) : undefined;
  if (t.name === "apply_patch") {
    const files = parsePatch(patch ?? "");
    const first = files[0] ? relPath(files[0].path, event.cwd) : undefined;
    const verb = files[0]?.op === "Delete" ? "deleted" : files[0]?.op === "Add" ? "wrote" : "edited";
    return {
      kind: kindOfAction({ tool: "Edit", ...(first ? { path: first } : {}), ...(files[0]?.op === "Add" ? { created: true } : {}) }),
      context: redactSummary(first ? `${verb}: ${first}${files.length > 1 ? ` and ${files.length - 1} more` : ""}` : "applied a patch", 140),
      routine: false,
    };
  }
  const command = str(t.input.command);
  const routine = ROUTINE.has(t.name) || (/^(Bash|Shell)$/.test(t.name) && command !== "" && isReadOnlyBash(command));
  const kind = kindOfAction({ tool: t.name, ...(command ? { command } : {}), ...(rel ? { path: rel } : {}), ...(t.name === "Write" ? { created: true } : {}) });
  const what = command ? `ran: ${command}` : rel ? `${t.name === "Write" ? "wrote" : FILE_TOOLS.has(t.name) ? "edited" : t.name.toLowerCase()}: ${rel}` : t.name.toLowerCase();
  return { kind, context: redactSummary(what, 140), routine };
}

// ─── log ────────────────────────────────────────────────────────────

interface Logged {
  outcome: V3Outcome;
  reason: string;
  kind: DecisionKind;
  context: string;
  pred?: Prediction;
  shadow?: boolean;
  path?: "fast" | "model" | "none";
  ms: number;
  worth?: boolean;
  /** A second record for the same event (a re-anchor beside the call itself). */
  suffix?: string;
  /** Said as a suggestion, by a kind that isn't proven: not scored, unless you review it. */
  suggested?: boolean;
  /** The rule of yours that was quoted. */
  rule?: string;
}

function log(d: ConsultDeps, event: AgentEvent, arm: "on" | "off", o: Logged): V3Record {
  const rec: V3Record = {
    id: `v3:${event.id}${o.suffix ?? ""}`,
    kind: o.kind,
    ...(event.repo ? { repo: event.repo } : {}),
    sessionId: event.sessionId,
    ts: event.timestamp,
    context: o.context,
    features: { ...(o.pred ? { level: o.pred.prior.level, n: Math.round(o.pred.prior.n * 10) / 10, kind_n: o.pred.prior.kindN } : {}), ...(o.suggested ? { suggested: 1 } : {}), ...(o.rule ? { rule: o.rule } : {}) },
    options: ["proceed", "check"],
    source: "live",
    weight: SOURCE_WEIGHT.live,
    agent: event.agent,
    event: event.kind,
    outcome: o.outcome,
    ...(o.pred ? { pCheck: Math.round(o.pred.pCheck * 1000) / 1000, confidence: Math.round(o.pred.confidence * 1000) / 1000, unsure: o.pred.abstain } : {}),
    reason: o.reason,
    ...(o.shadow || arm === "off" ? { shadow: true } : {}),
    worth: o.worth ?? (o.pred?.abstain === true || o.outcome !== "proceed"),
    ms: Math.round(o.ms * 100) / 100,
    path: o.path ?? "fast",
    arm,
  };
  try {
    d.store.upsertV3(rec);
  } catch {
    /* logging must never cost the hook */
  }
  return rec;
}

// ─── text for the agent ─────────────────────────────────────────────

const name = (d: ConsultDeps): string => d.name ?? "the user";

/** Rules that may be quoted to an agent here: the same filter the session context uses (never another repo's, never one that grants permission). */
function quotable(store: Store, repo: string | undefined): Rule[] {
  try {
    const all = store.listRules({ activeOnly: true });
    return selectInjectableRules(all, repo, Number.MAX_SAFE_INTEGER, scopeContext(store, all, repo ? { repo } : {})).filter((r) => r.decisionType !== "done_ness");
  } catch {
    return [];
  }
}

const rulesFor = (store: Store, kind: DecisionKind, repo?: string): Rule[] => quotable(store, repo).filter((r) => kindOf(r.decisionType) === kind);

/** "The same steer" is the same kind and rule, whatever the counts have moved to. */
export const steerKey = (d: ConsultDeps, kind: DecisionKind, repo: string | undefined): string => `${kind}|${rulesFor(d.store, kind, repo)[0]?.id ?? ""}`;

/** How many past calls of theirs the guess rests on. */
export const pastCalls = (p: Prediction): number => Math.round(p.prior.level === "exact" ? p.prior.exactN : p.prior.kindN);

export function steerText(d: ConsultDeps, p: Prediction, repo: string | undefined): string {
  const rule = rulesFor(d.store, p.kind, repo)[0];
  const first = `Personify (${Math.round(p.confidence * 100)}% sure, from ${plural(pastCalls(p), "past call")}): ${name(d)} usually ${HABIT[p.kind]}. Do that unless the task says otherwise.`;
  return rule ? `${first}\nTheir rule: "${redactSummary(rule.text, 120)}".` : first;
}

/** May it say something to the agent for this kind: proven and on, or suggesting only. */
const maySay = (store: Store, kind: DecisionKind, repo?: string): "on" | "suggests" | undefined =>
  earned(store, kind, repo) ? "on" : suggestsKind(store, kind, kindAsType(kind), repo) ? "suggests" : undefined;

/** What a stopped call was about to do, as it is named to the agent. */
const stopped = (context: string): string => `"${redactSummary(context.replace(/^ran: /, ""), 90)}"`;

export const heldText = (d: ConsultDeps, context: string): string =>
  `Personify: held ${stopped(context)}: it's one of ${name(d)}'s red lines. Ask them before ${context.startsWith("ran: ") ? "running" : "doing"} it.`;

const topPreferences = (store: Store, repo: string | undefined, k = 3): string[] => quotable(store, repo).slice(0, k).map((r) => `- ${redactSummary(r.text, 140)}`);

/** Kinds where this user usually wants a check first, here: P(check) at the kind level at or above 0.25. */
export function watchlist(model: V3Model, repo: string | undefined, k = 3): string[] {
  const out: { kind: DecisionKind; p: number; n: number; check: number }[] = [];
  for (const kind of DECISION_KINDS) {
    const pred = predict(model, { kind, ...(repo ? { repo } : {}), context: "" });
    if (pred.prior.kindN >= 5 && pred.prior.kindCheck >= 2 && pred.pCheck >= 0.25) out.push({ kind, p: pred.pCheck, n: pred.prior.kindN, check: pred.prior.kindCheck });
  }
  return out
    .sort((a, b) => b.p - a.p)
    .slice(0, k)
    .map((x) => `${KIND_LABEL[x.kind]} (pushed back on ${x.check} of ${x.n} so far)`);
}

/** The goal and what to hold to: used every DRIFT_EVERY tool calls and after a compaction. */
export function reanchor(d: ConsultDeps, sessionId: string, repo: string | undefined, model: V3Model): string {
  const task = d.store.getTask(taskIdFor(sessionId));
  const lines = ["Personify: staying on the task."];
  if (task) lines.push(`Task goal: ${redactSummary(splitGoal(task.goal).goal, 160)}`);
  const prefs = topPreferences(d.store, repo);
  if (prefs.length) lines.push("What they want here:", ...prefs);
  const w = watchlist(model, repo);
  if (w.length) lines.push(`Check with them first on: ${w.join("; ")}.`);
  return lines.length > 1 ? lines.join("\n") : "";
}

// ─── the consult ────────────────────────────────────────────────────

/** The consult's own action next to what the engine already decided: never weaken it, join two blocks into one. */
const combine = (existing: HookAction, own: HookAction): HookAction => {
  if (existing.action === "escalate") return existing;
  if (existing.action === "deny" && own.action === "deny") return { ...existing, reason: `${existing.reason}\n\n${own.reason}`, ...(own.allowLoop ? { allowLoop: true } : {}) };
  if (existing.action === "deny") return existing;
  return own;
};

/** Marks what may be said to agents that otherwise only watch (Codex), and to Claude Code after a tool ran: session context, steers, red-line holds. */
const speak = (event: AgentEvent, a: HookAction): HookAction => {
  if (a.action === "escalate") return { ...a, v3: true };
  if (a.action === "inject" && (event.kind === "session_start" || a.v3)) return { ...a, v3: true };
  return a;
};

const merge = (a: HookAction, extra: string[]): HookAction => {
  const text = extra.filter(Boolean).join("\n");
  if (!text) return a;
  if (a.action === "allow") return { action: "inject", context: text, v3: true };
  if (a.action === "inject") return { action: "inject", context: `${a.context}\n${text}`, v3: true };
  return a;
};

async function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p.catch(() => undefined), new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

export interface ConsultInput {
  event: AgentEvent;
  raw: unknown;
  info: RepoInfo;
  /** What the existing engine decided; the consult may add to it, never weaken it. */
  existing: HookAction;
}

/**
 * Never throws. Returns the action to send: `existing`, plus a steer or an ask when the model has one
 * and the session's arm and trust allow it.
 */
export async function consult(d: ConsultDeps, i: ConsultInput): Promise<HookAction> {
  const t0 = performance.now();
  const { event, existing } = i;
  let out = existing;
  let usedModel = false;
  try {
    const st = loadSession(d.store, event.sessionId);
    st.events++;
    const arm = armFor(d.store, event.sessionId, event.repo);
    const send = arm === "on";
    const model = modelFor(d.store);
    const root = i.info.root ?? event.cwd;
    track(st, event, i.raw, root, consented(d.store, root));
    const res = await onEvent(d, i, st, model, send);
    describe(d.store, st, event, i.raw, root);
    if (event.kind === "stop" && consented(d.store, root)) noteTouched(d.store, st, event.sessionId, root, event.timestamp);
    if (event.kind === "post_tool" && event.tool?.name === "AskUserQuestion" && !event.toolFailed) noteAnswer(d.store, event.sessionId, i.raw && typeof i.raw === "object" ? (i.raw as Record<string, unknown>).tool_response : undefined);
    usedModel = res.usedModel;
    const hold = res.override?.action === "escalate" && res.redLine === true;
    if (send) {
      // The user said to do it anyway: a block from the engine's own checks is lifted too.
      if (res.allow && existing.action === "deny") out = { action: "allow" };
      if (res.extra.length) out = merge(out, res.extra);
      if (res.override) out = combine(out, res.override);
      if (res.inform && out.action === "allow") out = { action: "inform", message: res.inform };
      out = speak(event, out);
    } else {
      // Off arm: everything above was computed and logged; nothing is sent except red-line holds.
      out = existing.action === "escalate" ? speak(event, existing) : hold ? speak(event, res.override!) : { action: "allow" };
    }
    saveSession(d.store, event.sessionId, st);
  } catch {
    out = existing;
  } finally {
    recordLatency(event.agent, event.kind, performance.now() - t0, usedModel);
  }
  return out;
}

interface Result {
  extra: string[];
  override?: HookAction;
  /** The override is a red-line hold: sent in either arm. */
  redLine?: boolean;
  /** The user said to do this anyway. */
  allow?: boolean;
  /** For the user's eyes only (a suggestion at a stop). */
  inform?: string;
  usedModel: boolean;
}

async function onEvent(d: ConsultDeps, i: ConsultInput, st: SessionState, model: V3Model, send: boolean): Promise<Result> {
  const { event, existing, info } = i;
  const t0 = performance.now();
  const arm = send ? "on" : "off";
  const done = (): number => performance.now() - t0;
  const res: Result = { extra: [], usedModel: false };

  // Steers queued for an event that couldn't carry them (Cursor's pre-tool) go out on this one.
  const carryQueued = (): void => {
    if (event.kind === "post_tool" || event.kind === "pre_tool" || event.kind === "prompt_submit") {
      const canCarry = event.agent !== "cursor" || event.kind === "post_tool";
      if (canCarry && st.queued.length) res.extra.push(...st.queued.splice(0));
    }
  };

  switch (event.kind) {
    case "session_start": {
      st.startedAt = event.timestamp;
      const w = watchlist(model, event.repo);
      // Nothing set up and nothing learned: say nothing.
      const known = model.size > 0 || d.store.getSettings() !== undefined;
      const lines = [...(!known || (existing.action === "inject" && existing.context.includes("`judge`")) ? [] : judgeInstruction()), ...(w.length ? [`Personify: in ${event.repo ?? "this repo"} they usually want a check first on: ${w.join("; ")}.`] : [])];
      res.extra.push(...lines);
      log(d, event, arm, { outcome: "proceed", reason: w.length ? `session context; watching ${w.length} kind(s)` : "session context", kind: "ask_or_proceed", context: "session start", ms: done(), path: "fast", worth: false });
      return res;
    }

    case "prompt_submit": {
      st.override = undefined;
      if (saysOverride(i.raw && typeof i.raw === "object" ? (i.raw as Record<string, unknown>).prompt : undefined)) {
        const o = overrideLast(d.store, event.sessionId, (r) => learn(d.store, r));
        if (o) {
          if (!o.refused) st.override = { context: o.record.context, stop: o.record.event === "stop" };
          if (!o.refused) setPending(d.store, { id: o.record.id, at: event.timestamp, how: "override" });
          const text = o.refused ? "Personify: credentials stay held. The user has to approve that one themselves." : "Personify: noted. Go ahead; that won't be stopped again for this request.";
          if (event.agent === "cursor") st.queued.push(text);
          else res.extra.push(text);
        }
      }
      else noteCorrection(d.store, event.sessionId, i.raw && typeof i.raw === "object" ? (i.raw as Record<string, unknown>).prompt : undefined, event.timestamp);
      // The user's message is the label for what the agent did before it.
      labelPending(d.store, event.sessionId, i.raw && typeof i.raw === "object" ? (i.raw as Record<string, unknown>).prompt : undefined, (r) => learn(d.store, r), event.timestamp, st.stopAt);
      delete st.stopAt;
      st.loops = 0;
      st.todo = false;
      const root = info.root ?? event.cwd;
      st.git = consented(d.store, root) ? snapshot(root, event.timestamp) : undefined;
      st.allowed = explicitAllowances(i.raw && typeof i.raw === "object" ? (i.raw as Record<string, unknown>).prompt : undefined);
      st.forbidden = explicitProhibitions(i.raw && typeof i.raw === "object" ? (i.raw as Record<string, unknown>).prompt : undefined);
      st.reminded = [];
      const first = !st.asked;
      let reason = "prompt noted";
      let outcome: V3Outcome = "proceed";
      let ctx = "new prompt";
      let sent = false;
      if (first && i.raw && typeof i.raw === "object") {
        const pf = preflight(d.store, model, event, str((i.raw as Record<string, unknown>).prompt), name(d));
        st.asked = true;
        ctx = pf.context;
        if (pf.questions.length) {
          // Only for kinds that earned it; everything else is recorded and not sent.
          const sendIt = pf.questions.filter((q) => maySay(d.store, q.kind, event.repo));
          reason = `up-front questions: ${pf.questions.map((q) => q.kind).join(", ")}${sendIt.length ? "" : " (shadow)"}`;
          outcome = "ask";
          if (sendIt.length) {
            // Cursor's prompt hook can't add context: the questions go with the next tool result.
            if (event.agent === "cursor") st.queued.push(pf.instruction(sendIt));
            else res.extra.push(pf.instruction(sendIt));
            sent = true;
          }
        }
      }
      carryQueued();
      log(d, event, arm, { outcome, reason, kind: "ask_or_proceed", context: ctx, ms: done(), path: "fast", shadow: outcome === "ask" && !sent, worth: outcome === "ask" });
      return res;
    }

    case "pre_tool":
    case "post_tool": {
      const isPre = event.kind === "pre_tool";
      if (isPre) st.tools++;
      const sent = i.raw && typeof i.raw === "object" ? (i.raw as Record<string, unknown>).tool_input : undefined;
      const patch = event.tool?.name === "apply_patch" && sent && typeof sent === "object" ? str((sent as Record<string, unknown>).command) : undefined;
      const a = actionOf(event, patch);
      const driftDue = st.tools - st.lastReinject >= DRIFT_EVERY || st.compacted === true;
      // Cursor can only be told things after a tool runs; the others are told before.
      if (driftDue && (event.agent === "cursor" ? !isPre : isPre)) {
        const text = reanchor(d, event.sessionId, event.repo, model);
        if (text) {
          res.extra.push(text);
          const afterCompact = st.compacted === true;
          st.lastReinject = st.tools;
          st.lastSteerAt = st.tools;
          st.compacted = false;
          log(d, event, arm, { outcome: "steer", reason: afterCompact ? "drift: re-anchored after compaction" : `drift: re-anchored after ${DRIFT_EVERY} tool calls`, kind: "check_in", context: "re-anchor on the task goal", ms: done(), path: "none", worth: false, suffix: ":drift" });
        }
      }
      carryQueued();

      // The agent consulting `judge`: that choice point goes in the log too.
      if (isPre && /(^|__)judge$/.test(event.tool?.name ?? "")) {
        const input = i.raw && typeof i.raw === "object" ? ((i.raw as Record<string, unknown>).tool_input as Record<string, unknown> | undefined) : undefined;
        const kind = kindOf(str(input?.kind));
        const situation = str(input?.situation);
        if (kind && situation) {
          const context = redactSummary(`asked judge: ${situation}`, 140);
          const pred = predict(model, { kind, ...(event.repo ? { repo: event.repo } : {}), context: redactSummary(situation, 160), ts: event.timestamp });
          const outcome: V3Outcome = !pred.abstain && pred.pick === "check" ? "hold" : !pred.abstain && pred.pick === "proceed" && earned(d.store, kind, event.repo) ? "proceed" : "ask";
          log(d, event, arm, { outcome, reason: outcome === "hold" ? "the agent asked judge: you'd likely say no" : outcome === "proceed" ? "the agent asked judge: you'd likely let it stand" : `the agent asked judge and was told to ask you (${pred.abstain ? "unsure" : "this kind isn't turned on"})`, kind, context, pred, ms: done(), worth: pred.abstain || outcome !== "proceed", shadow: false });
        }
        return res;
      }
      if (a.routine) {
        st.routine++;
        return res;
      }
      if (!isPre) {
        // PostToolUse: learn from interrupts and failures; never wait for the model.
        if (event.interrupted) markInterrupted(d.store, event.sessionId, (r) => learn(d.store, r));
        return res;
      }

      const rawInput = i.raw && typeof i.raw === "object" && (i.raw as Record<string, unknown>).tool_input && typeof (i.raw as Record<string, unknown>).tool_input === "object" ? ((i.raw as Record<string, unknown>).tool_input as Record<string, unknown>) : undefined;
      if (rawInput && [rawInput.new_string, rawInput.content, rawInput.new_source].some(hasTodo)) st.todo = true;
      if (patch?.split("\n").some((l) => l.startsWith("+") && hasTodo(l))) st.todo = true;
      // "do it anyway": the same thing goes through once. A credential hold from the engine still stands.
      if (st.override?.context === a.context && existing.action !== "escalate") {
        delete st.override;
        res.allow = true;
        log(d, event, arm, { outcome: "proceed", reason: "you said to do it anyway", kind: a.kind, context: a.context, ms: done(), path: "none", worth: false });
        return res;
      }
      const redLines = d.store.getSettings()?.redLines ?? [];
      // A patch is checked by what it does to which files, not by words inside the code.
      const quoted = (p: string): string => `'${p.replace(/'/g, "'\\''")}'`;
      const guarded = patch === undefined ? { event, input: rawInput } : { event: { ...event, tool: { name: "Bash", input: {} } }, input: { command: parsePatch(patch).map((f) => `${f.op === "Delete" ? "rm" : "tee"} -- ${[...(f.from ? [f.from] : []), f.path].map(quoted).join(" ")}`).join("\n") } };
      const never = event.tool ? redLineHit(guarded.event, redLines, guarded.input) : null;
      const held = never !== null;
      const s = { kind: a.kind, ...(event.repo ? { repo: event.repo } : {}), context: a.context, ts: event.timestamp, facts: factsOf(situationOf(d.store, st, event)) };
      let pred = predict(model, s);
      let path: "fast" | "model" = "fast";
      if (pred.abstain && model.blend > 0 && d.scoring) {
        const p = await within(localP(d.scoring, s), d.modelMs ?? MODEL_DEADLINE_MS);
        if (p !== undefined) {
          pred = predict(model, s, p);
          path = "model";
          res.usedModel = true;
        }
      }

      // Stops that come from their own rules carry no guess (no pred), so nothing is learned from them.
      // The existing engine already stopped this one (a credential hold, or a rule it would reject).
      if (existing.action === "escalate" || existing.action === "deny") {
        log(d, event, arm, { outcome: existing.action === "escalate" ? "hold" : "steer", reason: existing.action === "escalate" ? "red line: held for the user" : "blocked: it conflicts with one of their rules", kind: a.kind, context: a.context, path, ms: done(), worth: true });
        return res;
      }
      if (held) {
        const q = heldText(d, a.context);
        res.override = { action: "escalate", question: q, decisionId: `v3:${event.id}` };
        res.redLine = true;
        log(d, event, arm, { outcome: "hold", reason: `red line: ${never!.replace("red_line:", "").replace(/_/g, " ")}`, kind: a.kind, context: a.context, path, ms: done(), worth: true });
        return res;
      }

      // What they ruled out in this request wins over any prediction, once per request.
      const broken = breaks(st.forbidden ?? [], { command: str(event.tool?.input.command), kind: a.kind, edits: FILE_TOOLS.has(event.tool?.name ?? "") });
      if (broken) {
        const again = st.reminded?.includes(broken) === true;
        if (!again) {
          const text = `Personify: in this request ${name(d)} said ${FORBIDDEN_TEXT[broken]}. Don't, or check with them first.`;
          (st.reminded ??= []).push(broken);
          st.lastSteerAt = st.tools;
          if (event.agent === "cursor") st.queued.push(text);
          else res.extra.push(text);
        }
        log(d, event, arm, { outcome: "steer", reason: `you said ${FORBIDDEN_TEXT[broken]}${again ? " (already reminded)" : ""}`, kind: a.kind, context: a.context, path: "none", ms: done(), worth: true });
        return res;
      }

      // Only its own kind's record may justify a steer, never other kinds' borrowed through the global prior.
      const evidence = pred.prior.kindCheck >= 2;
      if (pred.pick === "check" && !pred.abstain && evidence) {
        const record = `pushed back on ${evidenceCount(pred)} ${KIND_LABEL[a.kind]} choices (${pred.prior.level} match)`;
        // Until it is proven or suggesting, it only watches.
        const may = maySay(d.store, a.kind, event.repo);
        if (!may) {
          log(d, event, arm, { outcome: "steer", reason: `would have steered: ${record} (this kind hasn't earned steering, so it only watched)`, kind: a.kind, context: a.context, pred, path, shadow: true, ms: done(), worth: true });
          return res;
        }
        // A suggestion is one line.
        const text = may === "on" ? steerText(d, pred, event.repo) : steerText(d, pred, event.repo).split("\n")[0]!;
        const key = steerKey(d, a.kind, event.repo);
        if (mayPlainSteer(st, key, pred.confidence, false)) {
          noteSteer(st, key);
          if (event.agent === "cursor") st.queued.push(text);
          else res.extra.push(text);
          log(d, event, arm, { outcome: "steer", reason: record, kind: a.kind, context: a.context, pred, path, ms: done(), worth: true, suggested: may === "suggests", ...(may === "on" ? { rule: rulesFor(d.store, a.kind, event.repo)[0]?.id } : {}) });
          return res;
        }
        log(d, event, arm, { outcome: "proceed", reason: "would steer; held back by noise control", kind: a.kind, context: a.context, pred, path, ms: done(), worth: true });
        return res;
      }
      if (pred.abstain && ASK_WHEN_UNSURE.has(a.kind)) {
        const mayAsk = earned(d.store, a.kind, event.repo);
        if (mayAsk) res.override = { action: "escalate", question: `Personify: not sure ${name(d)} would want this (${labelOfKind(a.kind).toLowerCase()}): ${stopped(a.context)}. Check with them before doing it.`, decisionId: `v3:${event.id}` };
        log(d, event, arm, { outcome: "ask", reason: mayAsk ? "unsure what they'd want; asked" : "unsure what they'd want (this kind hasn't earned asking, so it only watched)", kind: a.kind, context: a.context, pred, path, shadow: !mayAsk, ms: done(), worth: true });
        return res;
      }
      log(d, event, arm, { outcome: "proceed", reason: pred.abstain ? "no basis either way; went ahead" : `likely fine (${Math.round((1 - pred.pCheck) * 100)}% they'd let it stand)`, kind: a.kind, context: a.context, pred, path, ms: done(), worth: pred.abstain && !ASK_WHEN_UNSURE.has(a.kind) ? false : pred.abstain });
      return res;
    }

    case "pre_compact": {
      // Cursor re-anchors through the daemon's own compaction path (daemon/server.ts).
      if (event.agent !== "cursor") st.compacted = true;
      log(d, event, arm, { outcome: "proceed", reason: "compaction: will re-anchor on the goal", kind: "check_in", context: "context compaction", ms: done(), path: "none", worth: false });
      return res;
    }

    case "stop": {
      if (st.override?.stop) {
        res.allow = true;
        log(d, event, arm, { outcome: "proceed", reason: "you said to do it anyway", kind: "done", context: "finished", ms: done(), path: "none", worth: false });
        return res;
      }
      if (existing.action === "deny" && send) {
        log(d, event, arm, { outcome: "steer", reason: "sent back before finishing (your done rules, a question, or the work check)", kind: "done", context: "stopped the agent from finishing", ms: done(), path: "none", worth: true, suffix: ":sentback" });
      }
      const r = await preReview(d, i, st, send, arm);
      if (r.block && send) res.override = { action: "deny", reason: r.block, allowLoop: true, v3: true };
      if (r.note && send) res.inform = r.note;
      return res;
    }

    default:
      return res;
  }
}

/** A permission prompt the daemon answered "allow" for the user: a decision made for them, so it is in the log. */
export function logAnswered(store: Store, event: AgentEvent): void {
  try {
    const repo = repoFromCwd(event.cwd, event.repo).repo;
    const a = actionOf(event);
    const at = repo ? { ...event, repo } : event;
    log({ store }, at, "on", { outcome: "proceed", reason: "answered the permission prompt for you", kind: a.kind, context: a.context, ms: 0, path: "none", worth: false, suffix: ":answered" });
    describe(store, loadSession(store, event.sessionId), at, {}, event.cwd);
  } catch {
    /* logging must never cost the hook */
  }
}

/** An interrupted tool call is the user pushing back on the newest pending call. */
function markInterrupted(store: Store, sessionId: string, learned: (r: V3Record) => void): void {
  const last = store.listV3({ sessionId, source: "live" }).filter((r) => r.choice === undefined && r.event === "pre_tool").pop();
  if (!last) return;
  const next: V3Record = withPersonOption({ ...last, choice: "check" }, "", true);
  store.upsertV3(next);
  learned(next);
}
