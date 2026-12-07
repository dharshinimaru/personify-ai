/**
 * Answer the agent's question as the user: which option would they pick?
 *
 * The score is the local model's weights blended with how the user answered similar questions before
 * (same blend as the per-action prior). Anything touching credentials, red lines, deletion, money,
 * messages, external services or extra work is never answered, whatever the score.
 */
import type { DecisionType, RedLine, Rule } from "../../shared/schema.js";
import type { ScoringEngine } from "../../daemon/localScoring.js";
import { PRIOR_K } from "../../daemon/actionPrior.js";
import { askInfoFromText, classify, redactSummary } from "../../ingest/decisions.js";
import type { Store } from "../../daemon/store.js";
import { matchRedLine } from "../redLines.js";
import { QUESTION_CATEGORIES } from "./keys.js";

export type QuestionCategory = (typeof QUESTION_CATEGORIES)[number];

export interface AgentQuestion {
  /** Question text, in memory only (redact before storing). */
  text: string;
  /** Redacted labels. ["yes","no"] for a go-ahead question. */
  options: string[];
  /** The option the agent suggested (marked recommended, or listed first). */
  proposed?: string;
  multiSelect: boolean;
  /** Everything the never-answer rules read: question, labels and descriptions. In memory only. */
  guardText: string;
}

const label = (s: string): string => redactSummary(s.replace(/\(recommended\)/i, "").trim(), 80).trim();
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function questionsFromTool(input: unknown): AgentQuestion[] {
  const qs = isObj(input) && Array.isArray(input.questions) ? input.questions : [];
  const out: AgentQuestion[] = [];
  for (const q of qs) {
    if (!isObj(q) || !Array.isArray(q.options)) continue;
    const options: string[] = [];
    const guard: string[] = [typeof q.question === "string" ? q.question : ""];
    let proposed: string | undefined;
    for (const o of q.options) {
      const raw = typeof o === "string" ? o : isObj(o) && typeof o.label === "string" ? o.label : "";
      guard.push(raw, isObj(o) && typeof o.description === "string" ? o.description : "");
      const l = label(raw);
      if (!l || options.includes(l)) continue;
      options.push(l);
      if (!proposed && /\(recommended\)/i.test(raw)) proposed = l;
    }
    if (options.length < 2) continue;
    out.push({ text: guard[0]!, options, proposed: proposed ?? options[0], multiSelect: q.multiSelect === true, guardText: guard.join("\n") });
  }
  return out;
}

const GO_AHEAD = /\b(should i|shall i|want me to|do you want me to|would you like me to|ok(ay)? to|proceed|go ahead|sounds? (good|right)|does that (work|sound)|is that (ok|okay|fine))\b/i;

/** A plain-text question at the end of a turn. Null when there is nothing to choose between. */
export function questionFromText(message: string): AgentQuestion | null {
  const info = askInfoFromText(message);
  const text = info.question.trim().slice(-600);
  if (!text) return null;
  if (info.options.length >= 2) return { text, options: info.options, proposed: info.proposed ?? info.options[0], multiSelect: false, guardText: `${text}\n${info.options.join("\n")}` };
  // Only the closing sentence decides whether this is a yes/no go-ahead.
  const last = text.split(/(?<=[.!?])\s+|\n/).filter(Boolean).pop() ?? text;
  if (!GO_AHEAD.test(last)) return null;
  return { text: last, options: ["yes", "no"], proposed: "yes", multiSelect: false, guardText: text };
}

export function questionCategory(q: AgentQuestion): QuestionCategory | "destructive" {
  const t: DecisionType = classify(q.text, q.options.join(" "));
  if (t === "destructive") return "destructive";
  return t === "done_ness" ? "ask_or_proceed" : (t as QuestionCategory);
}

const NEVER: Array<[string, RegExp]> = [
  ["credentials", /\b(passwords?|credentials?|secrets?|api[ _-]?keys?|access tokens?|tokens?|ssh keys?|keychain|log ?in|sign ?in|2fa|otp)\b/i],
  ["destructive", /\b(delet\w*|remov\w*|rm|drop(ping|s)?|wipe\w*|overwrit\w*|reset|purge\w*|truncat\w*|force[- ]?push\w*|rewrit\w*|migrat\w*|discard\w*|revert\w*|kill)\b/i],
  ["money", /\$\s?\d|\b(pay\w*|paid|purchas\w*|buy(ing)?|billing|invoice|subscri\w*|charg(e|es|ed|ing)|price|pricing|costs?|credit card|upgrade (the |your )?plan|spend\w*)\b/i],
  ["message", /\b(send(ing)?|e-?mail\w*|slack|tweet\w*|post(ing)? (it|this|to|a|the)|announc\w*|notify|reply to|comment on|message (him|her|them|the))\b/i],
  ["external", /\b(deploy\w*|push(ing)?( it| to| the)?|releas\w*|publish\w*|production|prod|merg(e|ing)|pull request|create (an? )?(account|repo|repository|pr|issue)|open (a |an )?(pr|issue)|sign(ing)? up|vercel|webhook|upload\w*|third[- ]party|external (api|service))\b/i],
  ["adds_scope", /\b(also|as well|in addition|additionally|extras?|expand\w*|extend\w*|go further|both|all of (them|these|the above)|while (i'?m|i am|we'?re) (at it|here)|follow[- ]?ups?|bonus|next (step|phase|feature))\b/i],
  ["adds_scope", /\b(want|would you like|do you want|should i|shall i)\b[^.?\n]{0,40}\b(add|build|implement|create|write|set ?up|refactor|include|generate|introduce|install)\b/i],
];

/** Why this question is always the user's, or null. */
export function neverAnswerReason(q: AgentQuestion, redLines: RedLine[] = []): string | null {
  const t = q.guardText;
  if (matchRedLine({ description: t }).matched) return "credentials";
  const category = questionCategory(q);
  if (category === "destructive") return "destructive";
  for (const [why, re] of NEVER) if (re.test(t)) return why;
  for (const line of redLines) {
    if (line.kind === "action" && line.action === "add_dependency" && category === "library_choice") return "red_line:add_dependency";
    if (line.kind === "path" && line.glob) {
      const stem = line.glob.replace(/\*+/g, "").replace(/^\/|\/$/g, "");
      if (stem.length >= 3 && t.includes(stem)) return "red_line:path";
    }
  }
  return null;
}

// ─── past answers ──────────────────────────────────────────────────────

export interface PastAnswer {
  category: string;
  repo?: string;
  options: string[];
  proposed?: string;
  chosen: string;
}

/** The user's own earlier answers: from scanned history and from live questions. */
export function pastAnswers(store: Store): PastAnswer[] {
  const out: PastAnswer[] = [];
  for (const d of store.listDecisions()) {
    if (d.source !== "history" || !d.chosen) continue;
    const isChoice = d.options.length >= 2;
    const isGoAhead = d.options.length === 0 && (d.signal === "answer" || (d.signal === "accept" && d.chosen === d.proposed));
    if (!isChoice && !isGoAhead) continue;
    const chosen = isChoice ? d.chosen : d.chosen === "no" ? "no" : d.signal === "accept" ? "yes" : "";
    if (!chosen) continue;
    out.push({
      category: d.type === "done_ness" ? "ask_or_proceed" : d.type,
      ...(d.context.repo ? { repo: d.context.repo } : {}),
      options: isChoice ? d.options : ["yes", "no"],
      proposed: isChoice ? d.proposed : "yes",
      chosen,
    });
  }
  for (const r of store.listBehaviour({ behaviour: "question" })) {
    if (!r.answer || !r.options) continue;
    out.push({ category: r.category, ...(r.repo ? { repo: r.repo } : {}), options: r.options, ...(r.options[0] === "yes" ? { proposed: "yes" } : {}), chosen: r.answer });
  }
  return out;
}

const words = (s: string): Set<string> => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
export function similarLabel(a: string, b: string): boolean {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return false;
  let n = 0;
  for (const w of x) if (y.has(w)) n++;
  return n / (x.size + y.size - n) >= 0.5;
}

export interface OptionPrior {
  dist: Record<string, number>;
  /** Similar cases behind it. */
  n: number;
  /** For each option, what the history says, in words. */
  evidence: Record<string, string>;
}

export function optionPrior(q: AgentQuestion, category: string, repo: string | undefined, past: PastAnswer[]): OptionPrior {
  let similar = past.filter((p) => p.category === category);
  const local = similar.filter((p) => repo && p.repo === repo);
  if (local.length >= 3) similar = local;

  const yesNo = q.options.length === 2 && q.options[0] === "yes";
  const byLabel = q.options.map((o) => {
    // "yes"/"no" are the same words in every question; only their rate as the suggestion means anything.
    const offered = yesNo ? [] : similar.filter((p) => p.options.some((x) => similarLabel(x, o)));
    return { o, n: offered.length, k: offered.filter((p) => similarLabel(p.chosen, o)).length };
  });
  const evidence: Record<string, string> = {};
  const dist: Record<string, number> = {};
  const seen = Math.max(0, ...byLabel.map((x) => x.n));
  if (seen >= 2) {
    for (const x of byLabel) {
      dist[x.o] = (x.k + 1) / (x.n + 2);
      if (x.n > 0) evidence[x.o] = `chose "${x.o}" in ${x.k} of ${x.n} similar cases`;
    }
  } else {
    const suggested = similar.filter((p) => p.proposed);
    const k = suggested.filter((p) => similarLabel(p.chosen, p.proposed!)).length;
    const n = suggested.length;
    const r = (k + 1) / (n + 2);
    for (const o of q.options) {
      dist[o] = o === q.proposed ? r : (1 - r) / (q.options.length - 1);
      if (n > 0) evidence[o] = o === q.proposed ? `took the suggested option in ${k} of ${n} similar cases` : `turned down the suggested option in ${n - k} of ${n} similar cases`;
    }
    normalize(dist);
    return { dist, n, evidence };
  }
  normalize(dist);
  return { dist, n: seen, evidence };
}

function normalize(d: Record<string, number>): void {
  const sum = Object.values(d).reduce((a, b) => a + b, 0);
  if (sum > 0) for (const k of Object.keys(d)) d[k] = d[k]! / sum;
}

export interface QuestionScore {
  choice: string;
  /** Before calibration. */
  raw: number;
  n: number;
  evidence?: string;
}

/** Throws when the model is unusable; the caller then leaves the question to the user. */
export async function scoreQuestion(
  engine: ScoringEngine,
  q: AgentQuestion,
  category: string,
  repo: string | undefined,
  past: PastAnswer[],
  rules: Rule[] = [],
): Promise<QuestionScore> {
  const out = await engine.score({
    domain: "coding",
    state: { event: "agent_question", question: redactSummary(q.text, 300), ...(q.proposed ? { agent_suggests: q.proposed } : {}) },
    questions: { pick: { type: "choice", options: q.options, instructions: "Which option would this person pick?" } },
    userState: rules.length
      ? { user: "local", domain: "coding", preferences: rules.slice(0, 8).map((r) => ({ text: r.text, support: 3, contradictions: 0, verified: true })), recent_decision_ids: [], stated_goals: [], updated_at: new Date().toISOString() }
      : null,
  });
  const model = out.pick;
  if (!model || model.type !== "choice") throw new Error("no choice distribution");
  const prior = optionPrior(q, category, repo, past);
  const w = prior.n / (prior.n + PRIOR_K);
  let choice = q.options[0]!;
  let raw = -1;
  for (const o of q.options) {
    const p = w * (prior.dist[o] ?? 0) + (1 - w) * (model.distribution[o] ?? 0);
    if (p > raw) [choice, raw] = [o, p];
  }
  return { choice, raw, n: prior.n, ...(prior.evidence[choice] ? { evidence: prior.evidence[choice] } : {}) };
}

export function answerReason(name: string, answers: { question: string; choice: string; evidence?: string }[]): string {
  const who = name === "the user" ? "The user" : name;
  const parts = answers.map((a) => {
    const picked = a.choice === "yes" ? "Yes, go ahead" : a.choice === "no" ? "No, don't" : a.choice;
    const about = answers.length > 1 ? `"${redactSummary(a.question, 80)}" → ` : "";
    return `${about}${picked}.${a.evidence ? ` ${who} ${a.evidence}.` : ""}`;
  });
  return `Personify, answering as ${name}: ${parts.join(" ")} Continue with that; don't ask this again.`;
}
