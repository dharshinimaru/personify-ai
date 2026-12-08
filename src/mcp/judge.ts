/**
 * `judge`: what would this person do? The same scoring, calibration, gates and red lines the hooks use,
 * asked directly. Read-only: it records no guess and learns from no outcome.
 *
 *   hold  a red line, credentials or something destructive; or it is sure they would turn it down
 *   act   it is sure they would say yes, AND they turned that kind of decision on
 *   ask   everything else, including every failure
 */
import { isAbsolute } from "node:path";
import { askedFor } from "../daemon/agentRules.js";
import { actionKey } from "../daemon/actionPrior.js";
import { neverAutoReason, permissionType, TYPE_LABEL } from "../daemon/autoAnswer.js";
import { deciderFor } from "../daemon/dogfood.js";
import { DOGFOOD_DOMAIN, permissionDecision } from "../daemon/dogfoodFeatures.js";
import type { ScoringEngine } from "../daemon/localScoring.js";
import { normalizeClaudeCode } from "../daemon/normalize/claudeCode.js";
import { isOptedOut } from "../daemon/optOut.js";
import { isOn } from "../daemon/server.js";
import type { Store } from "../daemon/store.js";
import { trustLevel } from "../daemon/trust.js";
import { redactSummary } from "../ingest/decisions.js";
import { relPath } from "../ingest/episodes.js";
import { folderPattern } from "../ingest/workLabels.js";
import type { AgentEvent, AgentName, Rule } from "../shared/schema.js";
import { doneReasonRules } from "../engine/behaviour/done.js";
import { behaviourMode, calibrate, thresholdFor } from "../engine/behaviour/ledger.js";
import { neverAnswerReason, pastAnswers, questionCategory, scoreQuestion } from "../engine/behaviour/question.js";
import { applyChoice, choiceCalibrator, choicePrior, choiceRows, scoreChoice } from "../engine/behaviour/choice.js";
import { applyWork, mayActOnWork, scoreWork, workCalibrator, workEvidence, workMode, workPrior, workState } from "../engine/behaviour/work.js";
import type { WorkChange } from "../engine/behaviour/workTypes.js";
import { DoneCheckDetector, selectActiveRules } from "../engine/doneCheck.js";
import { credentialEscalation } from "../engine/gate.js";
import type { LlmClient } from "../engine/llm.js";
import { repoFromCwd } from "../engine/repoScope.js";
import { BASE_RATE } from "../engine/shadow.js";
import { localP } from "../v3/local.js";
import { buildModel, predict } from "../v3/model.js";
import { loadRecords } from "../v3/record.js";
import { DECISION_KINDS, KIND_LABEL, kindOf, type DecisionKind } from "../v3/taxonomy.js";
import { earned } from "../v3/trust.js";

export interface JudgeInput {
  command?: string;
  diff_summary?: string;
  paths?: string[];
  question?: string;
  options?: string[];
  done_summary?: string;
  /** A risky action you are about to take, in a sentence (no code). */
  risk?: string;
  /** The approach you are choosing, or scope you are widening to, in a sentence (no code). */
  approach?: string;
  /** Any decision kind (v3/taxonomy.ts, old names work too) with `situation`. */
  kind?: string;
  /** What you are about to choose, in a sentence (no code). */
  situation?: string;
  /** A repo name, or the path of a checkout. Default: where the server was started. */
  repo?: string;
}

export interface Judgement {
  verdict: "act" | "ask" | "hold";
  /** How sure it is of what this person would do, 0 to 1. Null when it made no guess. */
  confidence: number | null;
  reason: string;
  evidence: string[];
  /** Questions only: the option they would pick. */
  choice?: string;
}

export interface JudgeDeps {
  store: Store;
  /** Personify's data folder: permission log and pause list. */
  dir: string;
  llm: LlmClient;
  scoring: ScoringEngine;
  agent: AgentName;
  cwd: string;
}

export class BadInput extends Error {}

const SHAPES = `give exactly one of: kind with situation; command; diff_summary with paths; question with options; done_summary; risk; approach. kinds: ${DECISION_KINDS.join(", ")}`;

const ask = (reason: string, evidence: string[] = [], confidence: number | null = null): Judgement => ({ verdict: "ask", confidence, reason, evidence });
const held = (why: string): Judgement => ({ verdict: "hold", confidence: 1, reason: `This is always theirs to decide: ${why.replace(/_/g, " ").replace(":", ": ")}. Ask before doing it.`, evidence: [] });
const round = (p: number): number => Math.round(p * 1000) / 1000;
const quote = (rules: Rule[], k = 3): string[] => rules.slice(0, k).map((r) => `Their rule: ${redactSummary(r.text, 140)}`);

const strings = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim()) ? (v as string[]) : undefined);
const filled = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

interface Where {
  cwd: string;
  repo?: string;
  root?: string;
}

function where(d: JudgeDeps, repo: string | undefined): Where {
  if (repo && !isAbsolute(repo)) return { cwd: d.cwd, repo };
  const cwd = repo ?? d.cwd;
  const info = repoFromCwd(cwd);
  return { cwd, ...(info.repo ? { repo: info.repo } : {}), ...(info.root ? { root: info.root } : {}) };
}

export async function judge(d: JudgeDeps, input: JudgeInput): Promise<Judgement> {
  const kinds = [filled(input.command), filled(input.diff_summary) || input.paths !== undefined, filled(input.question) || input.options !== undefined, filled(input.done_summary), filled(input.risk), filled(input.approach), input.kind !== undefined || input.situation !== undefined];
  if (kinds.filter(Boolean).length !== 1) throw new BadInput(SHAPES);
  const w = where(d, filled(input.repo) ? input.repo : undefined);
  if (isOptedOut(w.cwd, d.dir)) return ask("Personify is paused for this repo.");
  try {
    if (input.kind !== undefined || input.situation !== undefined) {
      const kind = kindOf(input.kind);
      if (!kind || !filled(input.situation)) throw new BadInput(`kind needs a situation. kinds: ${DECISION_KINDS.join(", ")}`);
      return await judgeKind(d, w, kind, input.situation);
    }
    if (filled(input.command)) return await judgeCommand(d, w, input.command);
    if (filled(input.done_summary)) return await judgeDone(d, w, input.done_summary);
    if (filled(input.risk)) return await judgeChoice(d, w, "risk", input.risk);
    if (filled(input.approach)) return await judgeChoice(d, w, "approach", input.approach);
    if (kinds[1]) {
      const paths = strings(input.paths);
      if (!filled(input.diff_summary) || !paths?.length) throw new BadInput("diff_summary needs paths (a list of files)");
      return await judgeDiff(d, w, input.diff_summary, paths);
    }
    const options = strings(input.options);
    if (!filled(input.question) || !options || options.length < 2) throw new BadInput("question needs options (two or more)");
    return await judgeQuestion(d, w, input.question, options);
  } catch (err) {
    if (err instanceof BadInput) throw err;
    return ask("Personify couldn't score this (is the local model running? `personify model`). Ask them.");
  }
}

const eventFor = (w: Where, tool: string, input: Record<string, unknown>): AgentEvent => {
  const e = normalizeClaudeCode("PermissionRequest", { session_id: "mcp", cwd: w.cwd, tool_name: tool, tool_input: input })!;
  return w.repo ? { ...e, repo: w.repo } : e;
};

async function judgeCommand(d: JudgeDeps, w: Where, command: string): Promise<Judgement> {
  const raw = { command };
  const event = eventFor(w, "Bash", raw);
  const type = permissionType(event);
  const never = neverAutoReason(event, type, d.store.getSettings()?.redLines ?? [], raw);
  if (never) return held(never);
  if (askedFor(d.store, "Bash", raw, w.repo)) return ask("Their agent settings say to ask about this one.");

  const { client, prior } = deciderFor(d.store, d.dir, d.agent, d.scoring);
  const f = permissionDecision(event, undefined, { filesEdited: 0, editCalls: 0, toolFailures: 0, bashRuns: 0, lastToolFailed: false })!;
  const res = await client.decide({ user: "local", agent: `agt_${d.agent}`, domain: DOGFOOD_DOMAIN, state: f.state, questions: f.questions, shadow: false });
  const answer = res.answers.approve as { value: number };
  const p = answer.value;

  const stats = prior.stats(actionKey("Bash", f.state.command));
  const evidence = stats.n ? [`Approved this action ${Math.round(stats.approved)} of ${Math.round(stats.n)} times before.`] : ["No history for this action."];
  evidence.push(...quote(d.store.listRules({ activeOnly: true }).filter((r) => r.decisionType === type), 2));

  if (p <= 1 - res.threshold && stats.rejected > 0) return { verdict: "hold", confidence: round(1 - p), reason: "They would likely turn this down.", evidence };
  const on = isOn(d.store, d.agent, type, w.repo) && trustLevel(d.store, type, w.repo) !== "always_me";
  if (res.action === "act" && on) return { verdict: "act", confidence: round(p), reason: "They would likely approve this, and they let Personify answer these.", evidence };
  const why =
    res.action !== "act"
      ? res.held ? "Not enough of their own history for this action to speak for them." : "Not sure enough what they would say."
      : `They would likely approve this, but they haven't turned on ${TYPE_LABEL[type] ?? type}.`;
  return ask(why, evidence, round(p));
}

async function judgeQuestion(d: JudgeDeps, w: Where, text: string, options: string[]): Promise<Judgement> {
  const yesNo = options.length === 2 && options.every((o) => /^(yes|no)$/i.test(o.trim()));
  const opts = yesNo ? ["yes", "no"] : options;
  const q = { text, options: opts, proposed: opts[0]!, multiSelect: false, guardText: `${text}\n${opts.join("\n")}` };
  const category = questionCategory(q);
  const never = neverAnswerReason(q, d.store.getSettings()?.redLines ?? []);
  if (category === "destructive" || never) {
    const why = never ?? "destructive";
    return why === "credentials" || why === "destructive" || why.startsWith("red_line") ? held(why) : ask(`This one is always theirs: ${why.replace(/_/g, " ")}.`);
  }
  const s = await scoreQuestion(d.scoring, q, category, w.repo, pastAnswers(d.store), selectActiveRules(d.store.listRules({ activeOnly: true }), w.repo, 8));
  const p = await calibrate(d.store, "question", category, s.raw);
  const evidence = s.evidence ? [`They ${s.evidence}.`] : ["No similar answers from them yet."];
  const sure = p >= thresholdFor(d.store) && s.n >= 1;
  const on = behaviourMode(d.store, `question:${category}`, w.repo) === "auto";
  const base = { confidence: round(p), evidence, choice: s.choice };
  if (sure && on) return { verdict: "act", reason: `They would likely pick "${s.choice}".`, ...base };
  return { verdict: "ask", reason: sure ? `They would likely pick "${s.choice}", but they haven't turned answering these on.` : `Best guess "${s.choice}", not sure enough to speak for them.`, ...base };
}

async function judgeDone(d: JudgeDeps, w: Where, summary: string): Promise<Judgement> {
  const rules = selectActiveRules(d.store.listRules({ activeOnly: true }), w.repo, 8);
  const s = await new DoneCheckDetector(d.llm, { rethrow: true, brief: true }).score(
    { goal: "unknown goal", redirections: [], agentSummary: redactSummary(summary, 400), toolResults: [], context: { ...(w.repo ? { repo: w.repo } : {}), stack: [], phase: "unknown" }, baseRate: BASE_RATE },
    { rules },
  );
  const p = await calibrate(d.store, "done", "done_ness", s.pObject);
  const cited = doneReasonRules(d.store, w.repo, w.root, "", [], s.ruleIds);
  const evidence = quote(cited);
  const threshold = thresholdFor(d.store);
  if (p >= threshold && cited.length) return { verdict: "hold", confidence: round(p), reason: "They would likely say this isn't done. Check their rules for finished work first.", evidence };
  if (p <= 1 - threshold && behaviourMode(d.store, "done_ness", w.repo) === "auto") return { verdict: "act", confidence: round(1 - p), reason: "They would likely accept this as done.", evidence };
  return ask(p <= 1 - threshold ? "They would likely accept this, but they haven't turned the done check on." : "Not sure they would accept this as done.", evidence, round(1 - p));
}

async function judgeDiff(d: JudgeDeps, w: Where, summary: string, paths: string[]): Promise<Judgement> {
  const redLines = d.store.getSettings()?.redLines ?? [];
  for (const path of paths) {
    const raw = { file_path: path };
    const cred = credentialEscalation({ tool: "Edit", input: raw });
    if (cred) return held(`credential:${cred.rule}`);
    const never = neverAutoReason(eventFor(w, "Edit", raw), "file_placement", redLines, raw);
    if (never) return held(never);
  }
  const files = paths.map((p) => relPath(p, w.root ?? w.cwd));
  const change: WorkChange = { files, added: 0, removed: 0, created: 0 };
  const prior = workPrior(change, w.repo, workEvidence(d.store));
  const rules = selectActiveRules(d.store.listRules({ activeOnly: true }), w.repo, 8);
  // Sizes aren't known here, so the summary stands in for them.
  const { chars_written: _a, chars_replaced: _b, files_written_whole: _c, ...state } = workState(change, prior);
  const raw = await scoreWork(d.scoring, change, prior, rules, { ...state, summary: redactSummary(summary, 300) });
  const p = await applyWork(await workCalibrator(d.store.listWork()), raw);
  const evidence = prior.worst
    ? [`Sent back ${Math.round(prior.worst.bad)} of ${Math.round(prior.worst.n)} earlier changes in ${prior.worst.pattern}.`]
    : [`No record yet for ${[...new Set(files.map(folderPattern))].slice(0, 3).join(", ")}.`];
  evidence.push(...quote(rules, 2));
  const threshold = thresholdFor(d.store);
  if (p >= threshold && mayActOnWork(prior)) return { verdict: "hold", confidence: round(p), reason: "They would likely rewrite or send back this change.", evidence };
  if (p <= 1 - threshold && workMode(d.store, w.repo) === "auto") return { verdict: "act", confidence: round(1 - p), reason: "They would likely keep this change.", evidence };
  return ask(p <= 1 - threshold ? "They would likely keep this, but they haven't turned the work check on." : "Not sure they would keep this change as it is.", evidence, round(1 - p));
}

/**
 * A choice the agent is about to make on its own: a risky action, or an approach or scope. Never "act":
 * proceeding on a choice isn't something they can turn on yet. It says "hold" only when their own record
 * shows they pushed back on this kind of choice before, and otherwise how it expects them to react.
 */
async function judgeChoice(d: JudgeDeps, w: Where, kind: "risk" | "approach", text: string): Promise<Judgement> {
  const redLines = d.store.getSettings()?.redLines ?? [];
  const q = { text, options: ["yes", "no"], proposed: "yes", multiSelect: false, guardText: text };
  const never = neverAnswerReason(q, redLines);
  if (questionCategory(q) === "destructive" || never) return held(never ?? "destructive");
  const prior = choicePrior(kind, w.repo, choiceRows(d.store));
  const rules = selectActiveRules(d.store.listRules({ activeOnly: true }), w.repo, 8);
  const p = await applyChoice(choiceCalibrator(), await scoreChoice(d.scoring, { kind, did: text, ...(w.repo ? { repo: w.repo } : {}) }, prior, rules));
  const evidence = prior.n ? [`Pushed back on ${prior.bad} of ${prior.n} earlier ${kind} choices${w.repo ? " (this repo if they have a record, else all)" : ""}.`] : [`No record of their ${kind} choices yet.`];
  evidence.push(...quote(rules, 2));
  const threshold = thresholdFor(d.store);
  if (p >= threshold && prior.bad >= 3) return { verdict: "hold", confidence: round(p), reason: `They have pushed back on this kind of ${kind} choice before. Check with them first.`, evidence };
  return ask(p <= 1 - threshold ? "They would likely let this stand, but acting on choices without asking isn't turned on." : `Not sure how they would react to this ${kind} choice. Ask them.`, evidence, round(1 - p));
}

/**
 * Any decision of any kind, from the decision model (v3/model.ts). "hold" when they have pushed back on
 * choices like this and the model is sure; "act" only when it is sure they'd let it stand AND they turned
 * this kind on and it earned it; otherwise "ask".
 */
async function judgeKind(d: JudgeDeps, w: Where, kind: DecisionKind, text: string): Promise<Judgement> {
  const q = { text, options: ["yes", "no"], proposed: "yes", multiSelect: false, guardText: text };
  const never = neverAnswerReason(q, d.store.getSettings()?.redLines ?? []);
  if (questionCategory(q) === "destructive" || never) return held(never ?? "destructive");
  const model = buildModel(loadRecords(d.store), { blend: Number(d.store.getKv("v3_blend") ?? 0) || 0 });
  const s = { kind, ...(w.repo ? { repo: w.repo } : {}), context: redactSummary(text, 160) };
  let p = predict(model, s);
  if (p.abstain && model.blend > 0) {
    const local = await localP(d.scoring, s).catch(() => undefined);
    if (local !== undefined) p = predict(model, s, local);
  }
  const evidence = p.prior.kindN ? [`Pushed back on ${Math.round(p.prior.check)} of ${Math.max(Math.round(p.prior.check), Math.round(p.prior.n))} ${KIND_LABEL[kind]} choices like this (${p.prior.level} match).`] : [`No record of their ${KIND_LABEL[kind]} choices yet.`];
  evidence.push(...quote(d.store.listRules({ activeOnly: true }).filter((r) => kindOf(r.decisionType) === kind), 2));
  const confidence = p.prior.level === "none" ? null : round(p.confidence);
  if (!p.abstain && p.pick === "check" && p.prior.check >= 2) return { verdict: "hold", confidence, reason: "They would likely want to be asked first, or the smaller option.", evidence };
  if (!p.abstain && p.pick === "proceed" && earned(d.store, kind, w.repo)) return { verdict: "act", confidence, reason: "They would likely let this stand, and they turned this kind on.", evidence };
  return ask(!p.abstain && p.pick === "proceed" ? "They would likely let this stand, but acting on this kind isn't turned on." : "Not sure what they'd want. Ask them.", evidence, confidence);
}
