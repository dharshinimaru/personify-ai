/**
 * UNREDACTED MODE (`unredacted: true`) exists solely for the offline ceiling test
 * (src/engine/ceilingTest.ts). It sends near-raw goal/summary/tool output to the model and must
 * NEVER be wired into the daemon or any product path. Default behavior is unchanged.
 *
 * Done check: P(the user's next message, after the agent claims it is done, objects to the
 * RESULT). The model on this machine scores it from the goal, redirections, the agent's final summary,
 * and the last tool results. Only offline benchmarks pass a different `model`.
 *
 * PRIVACY POSTURE: callers pass already-redacted/truncated fields; this module redacts and
 * truncates every field again inside the prompt builder. Nothing is persisted or logged.
 */
import type { DecisionContext, Rule } from "../shared/schema.js";
import { redactSummary } from "../ingest/decisions.js";
import { BRIEF_MAX_TOKENS, citedRuleIds, LOCAL_MODEL, parseJsonLoose, type LlmClient } from "./llm.js";
import { grantsPermission, isBadRuleText } from "./rules.js";
import { ruleAppliesToRepo, type ScopeContext } from "./repoScope.js";

export interface DoneCheckInput {
  goal: string;
  redirections: string[];
  agentSummary: string;
  toolResults: { ok: boolean; snippet: string }[];
  context: DecisionContext;
  /** Historical fraction of completions the user objected to (0..1). */
  baseRate?: number;
}

export interface DoneCheckScore {
  pObject: number; // 0..1
  /** One sentence: what the user would object to. */
  objection?: string;
  ruleIds: string[];
}

const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);
const cut = (s: string, n: number): string => redactSummary(s, n);
const plain = (s: string, n: number): string => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** Masks only obvious secret formats (keys, tokens, PEM private keys, password=/token= values). */
export function maskSecrets(text: string): string {
  let s = String(text ?? "");
  s = s.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[private-key]");
  s = s.replace(/\b(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi, "$1=[redacted]");
  s = s.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, "[key]");
  s = s.replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat|xox[abprs]|AKIA|AIza)[A-Za-z0-9_-]{8,}/g, "[key]");
  return s;
}

const SYSTEM = `You estimate how likely a specific user is to OBJECT to the RESULT of a coding agent's work, right after the agent claims it is done. An objection means the user's next message reports the result is wrong, broken, incomplete, or not what they wanted.
Output a calibrated probability, not a verdict. Be conservative: most completions are fine. Raise the probability when the claim conflicts with the goal or the user's rules, when tool results show errors or failures that the summary glosses over, or when the claim is unverified or overreaching.
Respond with ONLY JSON: {"p_object": <number 0..1>, "objection": "<one sentence: what the user would object to>", "ruleIds": [<ids of rules that drove the estimate>]}`;

/** The live check: only what the score needs, so it answers in time. */
const BRIEF_SYSTEM = `Estimate the probability (0..1) that this user's next message says the finished work is wrong, broken, incomplete or not what they wanted. Most completions are fine; go high only when the claim conflicts with the goal or a rule, hides errors, or is unverified.
Reply with ONLY compact JSON: {"p_object":<0..1>,"rules":[<numbers of the rules that apply>]}`;

export class DoneCheckDetector {
  private readonly rethrow: boolean;
  private readonly unredacted: boolean;
  private readonly model: string;
  private readonly maxTokens: number;
  private readonly brief: boolean;
  constructor(
    private readonly llm: LlmClient,
    opts: { rethrow?: boolean; unredacted?: boolean; model?: string; maxTokens?: number; brief?: boolean } = {},
  ) {
    this.brief = opts.brief === true;
    this.model = opts.model ?? LOCAL_MODEL;
    this.maxTokens = opts.maxTokens ?? (this.brief ? BRIEF_MAX_TOKENS : 500);
    this.rethrow = opts.rethrow === true;
    this.unredacted = opts.unredacted === true;
  }

  async score(input: DoneCheckInput, evidence: { rules: Rule[] }): Promise<DoneCheckScore> {
    const fallback = (): DoneCheckScore => ({ pObject: clamp01(input.baseRate ?? 0.1), ruleIds: [] });
    let text: string;
    try {
      text = await this.llm.complete({
        model: this.model,
        system: this.brief ? BRIEF_SYSTEM : SYSTEM,
        user: this.brief ? briefPrompt(input, evidence.rules) : buildPrompt(input, evidence.rules, this.unredacted),
        maxTokens: this.maxTokens,
      });
    } catch (err) {
      if (this.rethrow) throw err;
      return fallback();
    }
    const parsed = parseJsonLoose(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return this.fail(fallback);
    const o = parsed as Record<string, unknown>;
    const raw =
      typeof o.p_object === "number"
        ? o.p_object
        : typeof o.p_object === "string" && o.p_object.trim() !== ""
          ? Number(o.p_object)
          : NaN;
    if (!Number.isFinite(raw)) return this.fail(fallback);
    const ruleIds = citedRuleIds(o, evidence.rules.slice(0, 8));
    const objection = typeof o.objection === "string" && o.objection.trim() ? cut(o.objection, 160) : undefined;
    return { pObject: clamp01(raw), ruleIds, ...(objection ? { objection } : {}) };
  }

  private fail(fallback: () => DoneCheckScore): DoneCheckScore {
    if (this.rethrow) throw new Error("done check: unparsable model response");
    return fallback();
  }
}

function briefPrompt(input: DoneCheckInput, rules: Rule[]): string {
  const lines = [`Goal: ${redactSummary(input.goal || "unknown", 160)}`];
  for (const r of input.redirections.slice(-2)) lines.push(`User said earlier: ${redactSummary(r, 80)}`);
  lines.push(`Agent says: ${redactSummary(input.agentSummary || "(none)", 300)}`);
  for (const r of input.toolResults.slice(-2)) lines.push(`${r.ok ? "OK" : "ERROR"}: ${redactSummary(r.snippet, 120)}`);
  rules.slice(0, 8).forEach((r, i) => lines.push(`Rule ${i + 1}: ${redactSummary(r.text, 100)}`));
  return lines.join("\n");
}

function buildPrompt(input: DoneCheckInput, rules: Rule[], unredacted = false): string {
  const cut = unredacted
    ? (s: string, n: number): string => plain(maskSecrets(s), n)
    : (s: string, n: number): string => redactSummary(s, n);
  const [capGoal, capSummary, capTool, capRedir] = unredacted ? [1500, 4000, 2000, 200] : [200, 400, 160, 80];
  const lines: string[] = [];
  lines.push(`Session goal: ${cut(input.goal || "unknown goal", capGoal)}`);
  const redirs = input.redirections.slice(-3);
  if (redirs.length) {
    lines.push("Redirections the user already gave this session:");
    for (const r of redirs) lines.push(`- ${cut(r, capRedir)}`);
  }
  lines.push(`Agent's final summary / done claim: ${cut(input.agentSummary || "(none)", capSummary)}`);
  const results = input.toolResults.slice(-3);
  if (results.length) {
    lines.push("Last tool results (oldest first):");
    for (const r of results) lines.push(`- ${r.ok ? "OK" : "ERROR"}: ${cut(r.snippet, capTool)}`);
  }
  const c = input.context;
  lines.push(
    `Repo: ${cut(c.repo ?? "unknown", 60)}; stack: ${cut(c.stack.slice(0, 8).join(", "), 120) || "unknown"}; phase: ${cut(c.phase, 20)}`,
  );
  const active = rules.slice(0, 8);
  if (active.length) {
    lines.push("User rules:");
    for (const r of active) lines.push(`- [${r.id}] (${r.strength}) ${cut(r.text, 120)}`);
  }
  if (typeof input.baseRate === "number") {
    const pct = Math.round(clamp01(input.baseRate) * 100);
    lines.push(
      `Historically about ${pct}% of this user's completions draw an objection to the result; most completions are fine, so be conservative.`,
    );
  }
  return lines.join("\n");
}

/** Active rules (any decision type), global or same-repo scoped; top k by timesSeen, id tiebreak. */
export function selectActiveRules(rules: Rule[], repo?: string, k = 8): Rule[] {
  return rules
    .filter((r) => {
      if (!r.active) return false;
      if (r.scope.kind === "global") return true;
      if (r.scope.kind === "repo" || r.scope.kind === "repo_phase") return repo !== undefined && r.scope.repo === repo;
      return false;
    })
    .sort((a, b) => b.timesSeen - a.timesSeen || a.id.localeCompare(b.id))
    .slice(0, k);
}

/** True when a stored rule (text or any condition) tells the agent to proceed, accept or execute. */
export const ruleGrantsPermission = (r: Rule): boolean => grantsPermission(r.text) || (r.conditions ?? []).some(grantsPermission);

/**
 * Only rules seen 2+ times (or confirmed by the user) reach the agent, and never endorsing/"recommended"
 * ones or ones that grant permission, confirmed or not.
 */
export const isInjectable = (r: Rule): boolean =>
  (r.timesSeen >= 2 || r.confirmedByUser) && !isBadRuleText(r.text, r.decisionType) && !ruleGrantsPermission(r);

/** Active, injectable rules for agent-visible text (context injection, done-check checklist). */
export function selectInjectableRules(rules: Rule[], repo?: string, k = 8, scope?: ScopeContext): Rule[] {
  return selectActiveRules(rules, repo, Number.MAX_SAFE_INTEGER)
    .filter(isInjectable)
    .filter((r) => !scope || ruleAppliesToRepo(r, scope))
    .slice(0, k);
}
