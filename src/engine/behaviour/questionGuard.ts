/**
 * What an agent asked, and whether it may ever be answered for the user. A leaf module so the
 * permission gate (daemon/autoAnswer.ts) can use the same rules without an import cycle.
 */
import type { DecisionType, RedLine } from "../../shared/schema.js";
import { askInfoFromText, classify, redactSummary } from "../../ingest/decisions.js";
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
