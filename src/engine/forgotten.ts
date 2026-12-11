/**
 * Rules you deleted stay deleted. Each one leaves a note (its words and where it applied), and nothing
 * learned later that means the same is saved. You can put it back with `personify rules restore`.
 */
import type { Rule, RuleScope } from "../shared/schema.js";
import { jaccard, tokens } from "./ruleWords.js";

export const FORGOTTEN_KEY = "forgotten_rules";
/** This close after normalising is the same rule. */
export const SAME_RULE = 0.9;

export interface Forgotten {
  id: string;
  words: string[];
  /** "global", or the scope as JSON. */
  scope: string;
  /** For "Before editing <path> ..." rules, which differ only by path. */
  path?: string;
  at: string;
  /** The rule itself, for restoring. Dropped when its repo's data is forgotten. */
  rule?: Rule;
}

interface Kv {
  getKv(key: string): string | undefined;
  setKv(key: string, value: string): void;
}

export const scopeKey = (s: RuleScope): string => (s.kind === "global" ? "global" : JSON.stringify(s));
const pathOf = (text: string): string | undefined => /^Before editing (.+?), follow /.exec(text)?.[1];
/** Words that change how a rule is said, not what it says. */
const FILLER = new Set(["alway", "always", "please", "should", "must", "make", "sure", "ensure", "remember", "just", "kindly"]);

export function ruleWords(text: string): string[] {
  const plain = text.replace(/\(you changed[^)]*\)/i, "").replace(/\b(?:do not|don'?t)\b/gi, "never");
  // "file" and "files" stem differently ("file", "fil"): dropping a final e lines them up.
  return [...new Set([...tokens(plain)].filter((w) => !FILLER.has(w)).map((w) => w.replace(/e$/, "")))].sort();
}

export function forgottenRules(store: Pick<Kv, "getKv">): Forgotten[] {
  try {
    const v = JSON.parse(store.getKv(FORGOTTEN_KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? (v as Forgotten[]) : [];
  } catch {
    return [];
  }
}

const save = (store: Kv, list: Forgotten[]): void => store.setKv(FORGOTTEN_KEY, JSON.stringify(list));

function same(f: Forgotten, r: Pick<Rule, "id" | "text" | "scope">): boolean {
  if (f.id === r.id) return true;
  if (f.scope !== "global" && f.scope !== scopeKey(r.scope)) return false;
  const path = pathOf(r.text);
  if (path !== undefined || f.path !== undefined) return path === f.path;
  return jaccard(new Set(f.words), new Set(ruleWords(r.text))) >= SAME_RULE;
}

export const isForgotten = (store: Pick<Kv, "getKv">, r: Pick<Rule, "id" | "text" | "scope">): boolean => forgottenRules(store).some((f) => same(f, r));

export function rememberForgotten(store: Kv, rule: Rule, now: Date = new Date()): void {
  const path = pathOf(rule.text);
  const entry: Forgotten = { id: rule.id, words: ruleWords(rule.text), scope: scopeKey(rule.scope), ...(path ? { path } : {}), at: now.toISOString(), rule };
  save(store, [...forgottenRules(store).filter((f) => f.id !== rule.id), entry]);
}

/** You added it again yourself: the note goes. */
export function unforget(store: Kv, rule: Pick<Rule, "id" | "text" | "scope">): void {
  const list = forgottenRules(store);
  const kept = list.filter((f) => !same(f, rule));
  if (kept.length !== list.length) save(store, kept);
}
