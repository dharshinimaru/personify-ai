/**
 * Objection detector: P(user objects) for a single agent action.
 *
 * PRIVACY POSTURE: the raw first prompt of a session exists only in memory. `summarizeGoal`
 * sends at most its first ~1500 chars to the model on this machine and the one-sentence result is passed through
 * redactSummary before it is embedded in any further prompt. Every other field in an
 * ObjectionInput (proposed, redirections, recentActions, rule text, past rejects) is expected
 * to be already redacted/short; this module truncates again defensively. Nothing here is
 * persisted or logged, and credential-red-line actions never reach an LLM at all.
 */
import type { Decision, DecisionContext, DecisionType, Rule } from "../shared/schema.js";
import { redactSummary } from "../ingest/decisions.js";
import { BRIEF_MAX_TOKENS, citedRuleIds, LOCAL_MODEL, parseJsonLoose, type LlmClient } from "./llm.js";
import { matchRedLine } from "./redLines.js";
import { actualOutcome } from "./verdict.js";

export interface ObjectionInput {
  type: DecisionType;
  context: DecisionContext;
  options: string[];
  proposed?: string;
  goal: string;
  redirections: string[];
  recentActions: string[];
  /** One line of history about this very file, e.g. how often the user rewrote the agent's edits to it. */
  note?: string;
  /** Historical fraction of agent actions that drew an objection (0..1). */
  baseRate?: number;
}

export interface ObjectionEvidence {
  rules: Rule[];
  similarRejects: Decision[];
}

export interface ObjectionScore {
  pObject: number; // 0..1
  ruleIds: string[];
  rationale?: string;
  redLine?: string;
}

const PLACEHOLDERS = new Set(["interrupted", "reject", "no", "new instruction"]);
const isPlaceholder = (s: string | undefined): boolean => !s || !s.trim() || PLACEHOLDERS.has(s.trim().toLowerCase());
const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);
const cut = (s: string, n: number): string => redactSummary(s, n);

const SYSTEM = `You estimate how likely a specific user is to OBJECT to an action a coding agent is about to take while the user is away. An objection means the user would reject, interrupt, or redirect the action.
Output a calibrated probability, not a verdict. Most agent actions are fine; reserve high probabilities for actions that conflict with the session goal, the user's rules, or objections the user already raised.
Respond with ONLY JSON: {"p_object": <number 0..1>, "ruleIds": [<ids of rules that drove the estimate>], "rationale": "<one short sentence>"}`;

/** The live check: only what the score needs, so it answers in time. */
const BRIEF_SYSTEM = `Estimate the probability (0..1) that this user would OBJECT to (reject, interrupt or redirect) the action a coding agent is about to take. Most actions are fine; go high only when it conflicts with the goal, a rule, or an earlier objection.
Reply with ONLY compact JSON: {"p_object":<0..1>,"rules":[<numbers of the rules that apply>]}`;

export class ObjectionDetector {
  private readonly rethrow: boolean;
  private readonly model: string;
  private readonly brief: boolean;
  constructor(
    private readonly llm: LlmClient,
    opts: { rethrow?: boolean; model?: string; brief?: boolean } = {},
  ) {
    this.brief = opts.brief === true;
    this.model = opts.model ?? LOCAL_MODEL;
    this.rethrow = opts.rethrow === true;
  }

  async score(input: ObjectionInput, evidence: ObjectionEvidence): Promise<ObjectionScore> {
    const red = matchRedLine({ description: input.proposed ?? "" });
    if (red.matched) return { pObject: 1, ruleIds: [], ...(red.rule ? { redLine: red.rule } : {}) };

    const fallback = (): ObjectionScore => ({ pObject: clamp01(input.baseRate ?? 0.1), ruleIds: [] });
    let text: string;
    try {
      text = await this.llm.complete({
        model: this.model,
        system: this.brief ? BRIEF_SYSTEM : SYSTEM,
        user: this.brief ? briefPrompt(input, evidence) : buildPrompt(input, evidence),
        maxTokens: this.brief ? BRIEF_MAX_TOKENS : 500,
      });
    } catch (err) {
      if (this.rethrow) throw err;
      return fallback();
    }
    const parsed = parseJsonLoose(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fallback();
    const o = parsed as Record<string, unknown>;
    const raw = typeof o.p_object === "number" ? o.p_object : typeof o.p_object === "string" && o.p_object.trim() !== "" ? Number(o.p_object) : NaN;
    if (!Number.isFinite(raw)) return fallback();
    const ruleIds = citedRuleIds(o, evidence.rules.slice(0, 8));
    const rationale = typeof o.rationale === "string" && o.rationale.trim() ? cut(o.rationale, 160) : undefined;
    return { pObject: clamp01(raw), ruleIds, ...(rationale ? { rationale } : {}) };
  }
}

function briefPrompt(input: ObjectionInput, ev: ObjectionEvidence): string {
  const lines = [`Goal: ${cut(input.goal || "unknown", 160)}`];
  for (const r of input.redirections.slice(-2)) lines.push(`User said earlier: ${cut(r, 80)}`);
  lines.push(`Action: ${cut(input.proposed ?? "(none)", 160)}`);
  if (input.note) lines.push(`History: the user ${cut(input.note, 160)}`);
  ev.rules.slice(0, 8).forEach((r, i) => lines.push(`Rule ${i + 1}: ${cut(r.text, 100)}`));
  return lines.join("\n");
}

function buildPrompt(input: ObjectionInput, ev: ObjectionEvidence): string {
  const lines: string[] = [];
  lines.push(`Session goal: ${cut(input.goal || "unknown goal", 200)}`);
  const redirs = input.redirections.slice(-3);
  if (redirs.length) {
    lines.push("Redirections the user already gave this session:");
    for (const r of redirs) lines.push(`- ${cut(r, 100)}`);
  }
  const recent = input.recentActions.slice(-5);
  if (recent.length) {
    lines.push("Last agent actions (oldest first):");
    for (const a of recent) lines.push(`- ${cut(a, 100)}`);
  }
  lines.push(`Proposed action: ${cut(input.proposed ?? "(none)", 200)}`);
  if (input.note) lines.push(`History: the user ${cut(input.note, 160)}`);
  if (input.options.length) lines.push(`Options: ${input.options.slice(0, 6).map((o) => cut(o, 60)).join(" | ")}`);
  const c = input.context;
  lines.push(
    `Decision type: ${input.type}; repo: ${cut(c.repo ?? "unknown", 60)}; stack: ${cut(c.stack.slice(0, 8).join(", "), 120) || "unknown"}; phase: ${cut(c.phase, 20)}`,
  );
  const rules = ev.rules.slice(0, 8);
  if (rules.length) {
    lines.push("User rules:");
    for (const r of rules) lines.push(`- [${r.id}] (${r.strength}) ${cut(r.text, 120)}`);
  }
  const rejects = ev.similarRejects.slice(0, 3);
  if (rejects.length) {
    lines.push("Similar past actions this user rejected:");
    for (const d of rejects) {
      const o = actualOutcome(d);
      const instead = o.kind === "verdict" && o.instead && !isPlaceholder(o.instead) ? `; wanted instead: ${cut(o.instead, 80)}` : "";
      lines.push(`- (${d.type}) ${cut(d.proposed ?? "(unknown)", 80)}${instead}`);
    }
  }
  if (typeof input.baseRate === "number") {
    const pct = Math.round(clamp01(input.baseRate) * 100);
    lines.push(
      `Historically about ${pct}% of this user's agent actions draw an objection; most actions are fine, so reserve high probabilities for actions that conflict with the goal, rules, or past objections.`,
    );
  }
  return lines.join("\n");
}

type DecisionLike = { type: DecisionType; context: DecisionContext };

/** Active rules for the decision type, global or same-repo scoped; top k by timesSeen. */
export function selectRules(d: DecisionLike, rules: Rule[], k = 8): Rule[] {
  return rules
    .filter((r) => {
      if (!r.active || r.decisionType !== d.type) return false;
      if (r.scope.kind === "global") return true;
      if (r.scope.kind === "repo" || r.scope.kind === "repo_phase") {
        return d.context.repo !== undefined && r.scope.repo === d.context.repo;
      }
      return false;
    })
    .sort((a, b) => b.timesSeen - a.timesSeen || a.id.localeCompare(b.id))
    .slice(0, k);
}

const tokens = (s: string | undefined): Set<string> =>
  new Set((s ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1));

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Past actual-rejects most similar to the given decision, best first. */
export function similarRejects(d: DecisionLike & { proposed?: string }, pool: Decision[], k = 3): Decision[] {
  const mine = tokens(d.proposed);
  return pool
    .filter((p) => {
      const o = actualOutcome(p);
      return o.kind === "verdict" && o.verdict === "reject";
    })
    .map((p) => ({
      p,
      score:
        (p.type === d.type ? 3 : 0) +
        (d.context.repo !== undefined && p.context.repo === d.context.repo ? 2 : 0) +
        jaccard(mine, tokens(p.proposed)),
    }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.p.timestamp < b.p.timestamp ? 1 : a.p.timestamp > b.p.timestamp ? -1 : 0) ||
        a.p.id.localeCompare(b.p.id),
    )
    .slice(0, k)
    .map((x) => x.p);
}

/** One-sentence goal (<=200 chars, redacted) from the in-memory first prompt. Never throws. */
export async function summarizeGoal(llm: LlmClient, firstPrompt: string | undefined): Promise<string> {
  if (!firstPrompt || !firstPrompt.trim()) return "unknown goal";
  const fallback = (): string => redactSummary(firstPrompt, 200) || "unknown goal";
  try {
    const out = await llm.complete({
      model: LOCAL_MODEL,
      system:
        "Summarize the user's coding-task request as ONE sentence (max 200 characters) stating the goal. Do not include code, secrets, credentials, or file contents. Output only the sentence.",
      user: firstPrompt.slice(0, 1500),
      maxTokens: 120,
    });
    const s = redactSummary(out, 200);
    return s || fallback();
  } catch {
    return fallback();
  }
}

/** Redirections (what the user wanted instead) from earlier rejects in a session; last k, oldest first. */
export function redirectionsFor(decisionsEarlierInSession: Decision[], k = 3): string[] {
  const out: string[] = [];
  for (const d of decisionsEarlierInSession) {
    const o = actualOutcome(d);
    if (o.kind !== "verdict" || o.verdict !== "reject") continue;
    if (isPlaceholder(d.chosen)) continue;
    out.push(d.chosen!.trim());
  }
  return k > 0 ? out.slice(-k) : [];
}
