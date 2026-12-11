/**
 * Picking the rule to forget the way you'd say it: `personify forget` (a numbered list), `forget 3`,
 * `forget the bash one`. The short code from `personify rules` still works.
 */
import { existsSync } from "node:fs";
import { openStore } from "../daemon/store.js";
import { ruleWords } from "../engine/forgotten.js";
import type { Rule } from "../shared/schema.js";
import type { CliEnv } from "./env.js";
import { forgetRule } from "./forget.js";
import type { Prompter } from "./io.js";
import { orderRules } from "./review.js";
import { matchRules } from "./rulesCmd.js";

type Out = { lines: string[]; ok: boolean };

/** Words that point rather than describe. */
const POINTING = new Set(["the", "a", "an", "one", "rule", "about", "that", "this", "my", "with", "for", "please"]);
/** Someone typed the placeholder from a help line. */
const PLACEHOLDER = /^<?(?:rule[-_ ]?)?(?:id|number)>?$|^<.*>$/i;

const numberedLine = (rules: Rule[], r: Rule): string => `  ${String(rules.indexOf(r) + 1).padStart(2)}. ${r.text}`;

/** The rules `words` could mean. `rules` is in the order it is numbered. */
export function pickRules(rules: Rule[], words: string): Rule[] {
  const said = words.trim().replace(/^#/, "");
  if (/^\d{1,3}$/.test(said)) return rules[Number(said) - 1] ? [rules[Number(said) - 1]!] : [];
  const byCode = matchRules(rules, said);
  if (byCode.length) return byCode;
  const wanted = said.toLowerCase().split(/\s+/).filter((w) => w && !POINTING.has(w));
  if (!wanted.length) return [];
  return rules.filter((r) => {
    const text = r.text.toLowerCase();
    const have = new Set(ruleWords(r.text));
    return wanted.every((w) => text.includes(w) || (ruleWords(w).length > 0 && ruleWords(w).every((x) => have.has(x))));
  });
}

function forgetMatched(env: CliEnv, rules: Rule[], said: string): Out {
  const found = pickRules(rules, said);
  if (found.length === 1) return forgetRule(env, found[0]!.id);
  if (!found.length) return { lines: [`  No rule matches "${said}". See them all with: personify forget`], ok: false };
  return { lines: [`  "${said}" could be any of these. Say the number, e.g. personify forget ${rules.indexOf(found[0]!) + 1}`, "", ...found.map((r) => numberedLine(rules, r))], ok: false };
}

export async function forgetCommand(env: CliEnv, io: Prompter, words: string[]): Promise<Out> {
  let said = words.join(" ").trim();
  if (said && PLACEHOLDER.test(said)) return { lines: [`  Put a number or a few words there, e.g. personify forget 3`], ok: false };
  if (!existsSync(env.dbPath)) return { lines: ["  Nothing learned yet."], ok: false };
  const store = openStore(env.dbPath);
  const rules = orderRules(store.listRules());
  store.close();
  if (said) return forgetMatched(env, rules, said);
  if (!rules.length) return { lines: ["  No rules to forget."], ok: true };
  for (const r of rules) io.print(numberedLine(rules, r));
  io.print();
  said = (await io.ask("Which one should I forget? A number or a few words (Enter to cancel): ")).trim();
  if (!said) return { lines: ["  Nothing was forgotten. Later: personify forget 3, or personify forget the bash one"], ok: true };
  return forgetMatched(env, rules, said);
}
