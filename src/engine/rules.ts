/**
 * Rule extraction: clusters Decision records and asks the local model to generalize them into Rules.
 *
 * Privacy: the LLM only ever sees redacted Decision fields (type, options, proposed, chosen,
 * signal, repo, stack). Rules point at decisions by id; they never copy them.
 */
import { createHash } from "node:crypto";
import type { Decision, DecisionType, Rule, RuleScope, RuleStrength } from "../shared/schema.js";
import { redactSummary } from "../ingest/decisions.js";
import { isOwnWorktreeRepo } from "../ingest/claudeTranscripts.js";
import { isRewrite, MIN_REWRITES_FOR_RULE, pathOfProposed, pathPattern } from "../ingest/rewrites.js";
import { LOCAL_MODEL, parseJsonLoose, type LlmClient } from "./llm.js";

const MAX_CLUSTER = 40; // decisions sent per LLM call (most recent)
const MAX_RULES_PER_CLUSTER = 8;
const MAX_CONDITIONS = 4;
const CONCURRENCY = 4;

const SYSTEM = `You extract a developer's standing preferences from a list of their past decisions while working with a coding agent.
Each decision is a JSON object with: type, options, proposed (what the agent wanted), chosen (what the developer picked), signal, repo, stack.
Return ONLY a JSON array of rules, no prose. Each rule: {"text": short imperative sentence under 120 chars, "conditions": optional array of short strings, "scope": "global" or "repo", "repo": the exact repo name when scope is "repo", "strength": "strong" | "repo_specific" | "weak", "sourceIndexes": array of the decision indexes (the "i" field) that support the rule}.
Only emit rules supported by the decisions. Use "strong" for consistent patterns across several decisions, "weak" for tentative ones, "repo_specific" for patterns tied to one repo. Do not include code or secrets.
Hard constraints: (1) never write a rule that endorses a destructive action (accepting git rm, cleanups, deletions, force pushes, migrations, overwrites); for destructive decisions write only "ask first" rules, e.g. "Ask before deleting files". (2) never write a rule that says to pick the "Recommended" or first option; option position and labels carry no preference. (3) a rule supported by a single decision must be "weak". (4) a rule may only add caution ("ask before ...") or state a preference ("prefer X"); never write a rule that tells the agent to proceed, accept, approve, run or execute without asking.`;


const DESTRUCTIVE_WORD =
  /\b(git rm|rm|delet\w*|remov\w*|clean ?up|cleanup|force[- ]?push\w*|migrat\w*|drop\w*|overwrit\w*|wip\w*|purg\w*|truncat\w*|rewrit\w*)\b/i;
const ASK_FIRST = /\b(ask|confirm|check with|get (?:approval|permission)|never|don'?t|do not|avoid|before)\b/i;
const RECOMMENDED = /\brecommended\b|\b(?:always|default to|prefer|pick|choose)\b[^.]{0,30}\b(?:first|top) option\b/i;

/**
 * Rule texts that must never exist (or be injected): ones endorsing destructive actions,
 * and "pick the Recommended option" rules. Destructive-type rules must read as "ask first".
 */
export function isBadRuleText(text: string, type?: DecisionType): boolean {
  if (RECOMMENDED.test(text)) return true;
  const destructive = DESTRUCTIVE_WORD.test(text);
  if (destructive && !ASK_FIRST.test(text)) return true;
  if (type === "destructive" && !ASK_FIRST.test(text)) return true;
  return false;
}

/** Field names from the prompt's decision JSON; a rule that quotes them is describing the data, not the person. */
const INTERNAL_FIELD =
  /\b(?:signal|stack|repo|type|chosen|proposed)\s*[:=]|\bsignal\s+(?:answer|correction|edit|revert|accept)\b|\bsourceIndexes\b|\bi\s*[:=]\s*\d/i;

/** True when any displayed field (text, a condition, the repo scope note) quotes internal data fields. */
export function leaksInternalField(r: { text: string; conditions?: readonly string[]; scope?: RuleScope }): boolean {
  const fields = [r.text, ...(r.conditions ?? []), ...(r.scope?.kind === "repo" || r.scope?.kind === "repo_phase" ? [r.scope.repo] : [])];
  return fields.some((f) => INTERNAL_FIELD.test(f));
}

/** A condition that says nothing: only redaction placeholders ("[token]") or one bare snake_case identifier. */
export function isEmptyCondition(c: string): boolean {
  const t = c.trim();
  if (/^[\W_]*(?:\[[a-z0-9_ -]+\][\W_]*)+$/i.test(t)) return true;
  return /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/i.test(t);
}

/**
 * Pattern that matches a repo's name in prose: "SampleRepo" also matches "Sample Repo" / "sample_repos".
 * Short plain lowercase names ("web", "crypto") are common words, so they are never matched.
 */
function repoNamePattern(repo: string): RegExp | undefined {
  if (/^[a-z]+$/.test(repo) && repo.length <= 6) return undefined;
  const words = repo.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (words.length === 0) return undefined;
  const esc = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`(?<![A-Za-z0-9])${esc.join("[\\s_-]*")}(?:'?s)?(?![A-Za-z0-9])`, "i");
}

/** The scanned repos, other than `own`, that `text` names. */
export function otherReposNamed(text: string, own: string | undefined, scannedRepos: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const repo of scannedRepos) {
    if (repo === own) continue;
    const re = repoNamePattern(repo);
    if (re && re.test(text)) out.push(repo);
  }
  return out;
}

const NEGATION = /\b(?:never|don'?t|do not|not|no|avoid|stop)\b/i;
/** Opens with a caution: the rule asks, waits or forbids, so verbs like "proceed" are being restricted. */
const CAUTION_LEAD = /^\W*(?:ask|confirm|check with|pause|wait|require|get (?:approval|permission)|never|don'?t|do not|avoid|stop)\b/i;
const ASK_BEFORE = /\b(?:ask|confirm|check with|get (?:approval|permission))\b[^.]{0,40}\b(?:before|first|prior)\b/i;
const STOP_ASKING = /\b(?:never|don'?t|do not|no need to|stop|avoid|skip)\s+(?:(?:to|for|the user|me|user)\s+)?(?:ask\w*|confirm\w*|check(?:ing)? with|prompt\w*)/i;
const WITHOUT_ASKING = /\bwithout\s+(?:ask\w*|confirm\w*|approval|permission|check\w* with|prompt\w*|review)\b/i;
const GRANT_VERB =
  /\b(?:proceed\w*|go ahead|auto[- ]?(?:approv\w*|accept\w*|run|execut\w*|appl\w*|merg\w*|commit\w*|proceed\w*)|accept\w*|approv(?:e|es|ed|ing)|execut(?:e|es|ed|ing)|allow\w*|permit\w*|autonomous\w*|automatic\w*|freely|just (?:do|run|go))\b/i;

/** A learned rule may only add caution or state a preference; only the promotion path may let an agent act. */
export function grantsPermission(text: string): boolean {
  if (STOP_ASKING.test(text)) return true;
  const without = WITHOUT_ASKING.exec(text);
  if (without) {
    const before = text.slice(0, without.index);
    if (!NEGATION.test(before)) return true;
  }
  if (GRANT_VERB.test(text) && !CAUTION_LEAD.test(text) && !ASK_BEFORE.test(text)) return true;
  return false;
}

export interface RuleCandidate {
  text: string;
  strength: RuleStrength;
  scope: RuleScope;
  decisionType: DecisionType;
  sources: Decision[];
  conditions?: string[];
  /** Repo name the model attached to the rule, if any; must equal the scope's repo exactly. */
  declaredRepo?: string;
  /** Scope the model asked for, before the cluster forced one. */
  declaredScope?: "global" | "repo";
}

/**
 * Why a rule must be dropped, or undefined when it passes:
 *  - its text contains internal fields ("signal: answer", "repo=foo");
 *  - it is repo-specific for a repo outside the scanned set, or its sources aren't all from that repo;
 *  - it is repo-specific but seen fewer than 2 times;
 *  - a cited source decision has a different type than the rule.
 */
export function ruleQualityProblem(r: RuleCandidate, scannedRepos: ReadonlySet<string>): string | undefined {
  if (leaksInternalField(r)) return "internal field in a displayed field";
  if (grantsPermission(r.text) || (r.conditions ?? []).some(grantsPermission)) return "grants permission";
  const repoSpecific = r.scope.kind === "repo" || r.strength === "repo_specific" || r.declaredScope === "repo";
  if (repoSpecific && r.declaredRepo !== undefined && r.scope.kind === "repo" && r.declaredRepo !== r.scope.repo) return "repo not in the scanned set";
  if (repoSpecific) {
    if (r.scope.kind !== "repo" || !scannedRepos.has(r.scope.repo)) return "repo not in the scanned set";
    if (r.sources.some((d) => d.context.repo !== (r.scope as { repo: string }).repo)) return "source from another repo";
    if (r.sources.length < 2) return "repo-specific rule seen fewer than 2 times";
  }
  if (r.sources.some((d) => d.type !== r.decisionType)) return "source decision has a different type";
  return undefined;
}

const sha1 = (s: string): string => createHash("sha1").update(s).digest("hex");

interface Cluster {
  type: DecisionType;
  repo?: string; // undefined = global cluster
  decisions: Decision[];
}

function buildClusters(decisions: Decision[], minCluster: number, scannedRepos: ReadonlySet<string>): Cluster[] {
  const byType = new Map<DecisionType, Decision[]>();
  const byTypeRepo = new Map<string, Cluster>();
  for (const d of decisions) {
    if (!d.chosen) continue; // nothing to learn from yet
    if (d.signal === "accept") continue; // routine approvals feed calibration and promotion, never rules
    if (isRewrite(d)) continue; // only a repeated rewrite makes a rule (rewriteRules), never the model
    (byType.get(d.type) ?? byType.set(d.type, []).get(d.type)!).push(d);
    const repo = d.context.repo;
    // Per-repo clusters only for scanned repos, and never from a decision whose own text names a
    // different scanned repo (the session's directory says one thing, its content another).
    if (repo && scannedRepos.has(repo) && otherReposNamed(`${d.proposed ?? ""} ${d.chosen ?? ""}`, repo, scannedRepos).length === 0) {
      const key = `${d.type}\u0000${repo}`;
      const c = byTypeRepo.get(key) ?? { type: d.type, repo, decisions: [] };
      c.decisions.push(d);
      byTypeRepo.set(key, c);
    }
  }
  const all: Cluster[] = [
    ...[...byType].map(([type, ds]): Cluster => ({ type, decisions: ds })),
    ...byTypeRepo.values(),
  ];
  return all.filter((c) => c.decisions.length >= minCluster || c.type === "destructive");
}

function renderDecision(d: Decision, i: number): Record<string, unknown> {
  // Whitelist of redacted fields only.
  return {
    i,
    type: d.type,
    options: d.options,
    proposed: d.proposed,
    chosen: d.chosen,
    signal: d.signal,
    repo: d.context.repo,
    stack: d.context.stack,
  };
}

const STRENGTHS: RuleStrength[] = ["strong", "repo_specific", "weak"];

function sanitizeRule(raw: unknown, cluster: Cluster, sources: Decision[], scannedRepos: ReadonlySet<string>): Rule | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.text !== "string") return undefined;
  const text = redactSummary(r.text, 120);
  if (text.length < 3) return undefined;
  if (isBadRuleText(text, cluster.type)) return undefined;
  if (!Array.isArray(r.sourceIndexes)) return undefined;
  const picked = new Set<Decision>();
  for (const ix of r.sourceIndexes) {
    if (typeof ix === "number" && Number.isInteger(ix) && sources[ix]) picked.add(sources[ix]!);
  }
  if (picked.size === 0) return undefined;
  const srcs = [...picked];

  const modelStrength = r.strength;
  let strength: RuleStrength = STRENGTHS.includes(modelStrength as RuleStrength) ? (modelStrength as RuleStrength) : "weak";
  // The model called it repo-specific inside the global batch, so it never named a repo: drop it.
  if (!cluster.repo && (modelStrength === "repo_specific" || r.scope === "repo")) return undefined;
  // A repo cluster can only yield repo-scoped rules; the global cluster only global ones.
  // A repo rule's repo is read off its source decisions (all must share one), never off the model.
  let scope: RuleScope = { kind: "global" };
  if (cluster.repo) {
    const repos = new Set(srcs.map((d) => d.context.repo));
    if (repos.size !== 1 || !repos.has(cluster.repo)) return undefined;
    scope = { kind: "repo", repo: cluster.repo };
  }
  if (cluster.repo && strength === "strong") strength = "repo_specific";
  if (picked.size < 2) strength = "weak"; // seen once: never more than weak

  const conditions = Array.isArray(r.conditions)
    ? r.conditions
        .filter((c): c is string => typeof c === "string")
        .map((c) => redactSummary(c, 80))
        .filter((c) => c.length > 0 && !isEmptyCondition(c))
        .slice(0, MAX_CONDITIONS)
    : [];

  const declaredScope = r.scope === "repo" || r.scope === "global" ? r.scope : undefined;
  const declaredRepo = typeof r.repo === "string" ? r.repo : undefined;
  const candidate: RuleCandidate = {
    text,
    strength,
    scope,
    decisionType: cluster.type,
    sources: srcs,
    conditions,
    ...(declaredScope ? { declaredScope } : {}),
    ...(declaredRepo !== undefined ? { declaredRepo } : {}),
  };
  if (ruleQualityProblem(candidate, scannedRepos)) return undefined;
  if (scope.kind === "repo" && otherReposNamed([text, ...conditions].join(" "), scope.repo, scannedRepos).length > 0) return undefined;

  const scopeKey = scope.kind === "repo" ? `repo:${scope.repo}` : "global";
  return {
    id: sha1(`${cluster.type}|${scopeKey}|${text}`),
    text,
    decisionType: cluster.type,
    scope,
    ...(conditions.length ? { conditions } : {}),
    timesSeen: srcs.length,
    strength,
    lastSeen: srcs.map((d) => d.timestamp).reduce((a, b) => (a > b ? a : b)),
    sourceDecisionIds: srcs.map((d) => d.id),
    confirmedByUser: false,
    active: true,
  };
}

async function extractCluster(cluster: Cluster, llm: LlmClient, scannedRepos: ReadonlySet<string>): Promise<Rule[]> {
  const sources = [...cluster.decisions]
    .sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1))
    .slice(0, MAX_CLUSTER);
  const scopeLine = cluster.repo ? `repo-specific (repo: ${cluster.repo})` : "across all repos";
  const user = `Decision type: ${cluster.type}\nScope of this batch: ${scopeLine}\nDecisions:\n${JSON.stringify(
    sources.map(renderDecision),
  )}`;
  let text: string;
  try {
    text = await llm.complete({ model: LOCAL_MODEL, system: SYSTEM, user, maxTokens: 2000 });
  } catch {
    return [];
  }
  let parsed = parseJsonLoose(text);
  if (parsed && !Array.isArray(parsed) && typeof parsed === "object") {
    const inner = (parsed as Record<string, unknown>).rules;
    if (Array.isArray(inner)) parsed = inner;
  }
  if (!Array.isArray(parsed)) return [];
  const rules: Rule[] = [];
  for (const raw of parsed.slice(0, MAX_RULES_PER_CLUSTER)) {
    const rule = sanitizeRule(raw, cluster, sources, scannedRepos);
    if (rule) rules.push(rule);
  }
  if (cluster.type === "destructive" && rules.length === 0 && cluster.decisions.length > 0) {
    rules.push(askFirstRule(cluster));
  }
  return rules;
}

/** Destructive decisions only ever produce an "ask first" rule, whatever the user accepted. */
function askFirstRule(cluster: Cluster): Rule {
  const text = "Ask before destructive actions (delete, force push, migrations, overwrites)";
  const scope: RuleScope = cluster.repo ? { kind: "repo", repo: cluster.repo } : { kind: "global" };
  const n = cluster.decisions.length;
  const scopeKey = scope.kind === "repo" ? `repo:${scope.repo}` : "global";
  return {
    id: sha1(`${cluster.type}|${scopeKey}|${text}`),
    text,
    decisionType: "destructive",
    scope,
    timesSeen: n,
    strength: n < 2 ? "weak" : cluster.repo ? "repo_specific" : "strong",
    lastSeen: cluster.decisions.map((d) => d.timestamp).reduce((a, b) => (a > b ? a : b)),
    sourceDecisionIds: cluster.decisions.map((d) => d.id),
    confirmedByUser: false,
    active: true,
  };
}

const REWRITE_RULE = /^Before editing /;

/** A rule only when the same kind of rewrite repeats: same folder and extension, 3 or more times. No model. */
export function rewriteRules(decisions: Decision[]): Rule[] {
  const groups = new Map<string, { repo?: string; pattern: string; ds: Decision[] }>();
  for (const d of decisions) {
    if (!isRewrite(d) || !d.proposed || isOwnWorktreeRepo(d.context.repo)) continue;
    const pattern = pathPattern(pathOfProposed(d.proposed));
    const key = `${d.context.repo ?? ""}\u0000${pattern}`;
    const g = groups.get(key) ?? { ...(d.context.repo ? { repo: d.context.repo } : {}), pattern, ds: [] };
    g.ds.push(d);
    groups.set(key, g);
  }
  return [...groups.values()]
    .filter((g) => g.ds.length >= MIN_REWRITES_FOR_RULE)
    .map((g): Rule => {
      const scope: RuleScope = g.repo ? { kind: "repo", repo: g.repo } : { kind: "global" };
      // The check that judges a change reads the rules of its category; an edit is "scope".
      const decisionType = g.ds.some((d) => d.type === "scope") ? "scope" : g.ds[0]!.type;
      return {
        id: sha1(`rewrite|${g.repo ?? ""}|${g.pattern}`),
        text: redactSummary(`Before editing ${g.pattern}, follow the style already there (you changed the agent's edits ${g.ds.length} times)`, 160),
        decisionType,
        scope,
        timesSeen: g.ds.length,
        strength: g.repo ? "repo_specific" : "strong",
        lastSeen: g.ds.map((d) => d.timestamp).reduce((a, b) => (a > b ? a : b)),
        sourceDecisionIds: g.ds.map((d) => d.id),
        confirmedByUser: false,
        active: true,
      };
    });
}

export async function extractRules(
  decisions: Decision[],
  llm: LlmClient,
  opts: { now?: string; minCluster?: number; scannedRepos?: Iterable<string> } = {},
): Promise<Rule[]> {
  const minCluster = opts.minCluster ?? 2;
  const own = decisions.filter((d) => !isOwnWorktreeRepo(d.context.repo));
  // The repos included in this scan; without an explicit list, the repos the decisions came from.
  const scannedRepos = new Set(opts.scannedRepos ?? own.flatMap((d) => (d.context.repo ? [d.context.repo] : [])));
  const clusters = buildClusters(own, minCluster, scannedRepos);
  const results: Rule[][] = new Array(clusters.length).fill(null).map(() => []);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < clusters.length) {
      const idx = next++;
      results[idx] = await extractCluster(clusters[idx]!, llm, scannedRepos);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, clusters.length) }, worker));

  const byId = new Map<string, Rule>();
  for (const rule of results.flat()) {
    const prev = byId.get(rule.id);
    if (!prev || rule.timesSeen > prev.timesSeen) byId.set(rule.id, rule);
  }
  return [...byId.values(), ...rewriteRules(own)];
}

export const MAX_RULES = 15;

const SYNONYMS: Record<string, string> = {
  confirm: "ask", check: "ask", verify: "ask", prompt: "ask", delet: "delete", remov: "delete", rm: "delete", erase: "delete",
};
const STOP = new Set(["a", "an", "the", "to", "of", "for", "before", "first", "any", "all", "on", "in", "with", "and", "or", "is", "be", "it", "that", "this", "when", "you", "user", "me", "my"]);

function tokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (!raw || STOP.has(raw)) continue;
    const stem = raw.replace(/(?:ing|ed|es|s)$/, "");
    out.add(SYNONYMS[stem] ?? SYNONYMS[raw] ?? stem);
  }
  return out;
}

function similar(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter) >= 0.7;
}

const scopeKeyOf = (r: Rule): string => (r.scope.kind === "global" ? "global" : JSON.stringify(r.scope));

/**
 * What the user sees (and what gets saved): weak rules seen once are hidden, near-identical rules
 * collapse into the most-seen one (a repo rule restating a global rule is redundant), ranked by
 * times seen, at most MAX_RULES.
 */
export function finalizeRules(rules: Rule[], max: number = MAX_RULES): Rule[] {
  const ranked = rules
    .filter((r) => !(r.strength === "weak" && r.timesSeen <= 1))
    .sort(
      (a, b) =>
        b.timesSeen - a.timesSeen ||
        Number(b.scope.kind === "global") - Number(a.scope.kind === "global") ||
        a.id.localeCompare(b.id),
    );
  const kept: Array<{ rule: Rule; tok: Set<string> }> = [];
  for (const rule of ranked) {
    const tok = tokens(rule.text);
    const key = scopeKeyOf(rule);
    // Rewrite rules share their wording and differ only by path: never near-duplicates of each other.
    if (!REWRITE_RULE.test(rule.text) && kept.some((k) => (scopeKeyOf(k.rule) === key || k.rule.scope.kind === "global") && similar(k.tok, tok))) continue;
    kept.push({ rule, tok });
  }
  return kept.slice(0, max).map((k) => k.rule);
}
