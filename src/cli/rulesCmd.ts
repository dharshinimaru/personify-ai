/** `personify rules` (list), `rules confirm <id>`, `rules --forgotten` and `rules restore <id>`. */
import { existsSync } from "node:fs";
import { forgottenRules, unforget } from "../engine/forgotten.js";
import { openStore } from "../daemon/store.js";
import type { Rule } from "../shared/schema.js";
import { ruleGrantsPermission } from "../engine/doneCheck.js";
import type { CliEnv } from "./env.js";
import { orderRules, ruleScopeLabel } from "./review.js";

/** Exact id, or a unique prefix of at least 4 characters. */
export function matchRules(rules: Rule[], idOrPrefix: string): Rule[] {
  return rules.filter((r) => r.id === idOrPrefix || (idOrPrefix.length >= 4 && r.id.startsWith(idOrPrefix)));
}

export function listRulesLines(env: CliEnv): string[] {
  if (!existsSync(env.dbPath)) return ["  Nothing learned yet. Run `personify init`."];
  const store = openStore(env.dbPath);
  const rules = store.listRules();
  store.close();
  if (rules.length === 0) return ["  No rules yet."];
  const flagged = rules.filter(ruleGrantsPermission);
  const lines = ["  ID        STRENGTH       SCOPE                  ACTIVE  CONFIRMED  RULE"];
  for (const r of orderRules(rules)) {
    lines.push(
      `  ${r.id.slice(0, 8)}  ${r.strength.replace(/_/g, "-").padEnd(13)}  ${ruleScopeLabel(r).slice(0, 21).padEnd(21)}  ${(r.active ? "yes" : "no").padEnd(6)}  ${(r.confirmedByUser ? "yes" : "no").padEnd(9)}  ${r.text}${ruleGrantsPermission(r) ? "  [GRANTS PERMISSION: never shown to agents]" : ""}`,
    );
  }
  if (flagged.length > 0) {
    lines.push("", `  ${flagged.length} rule${flagged.length === 1 ? "" : "s"} grant${flagged.length === 1 ? "s" : ""} permission (tell the agent to proceed, accept or execute). They are never shown to agents, even if confirmed.`);
  }
  return lines;
}

export function confirmRule(env: CliEnv, idOrPrefix: string): { lines: string[]; ok: boolean } {
  if (!existsSync(env.dbPath)) return { lines: ["  Nothing learned yet."], ok: false };
  if (!idOrPrefix) return { lines: ["  Usage: personify rules confirm <id>   (ids from `personify rules`)"], ok: false };
  const store = openStore(env.dbPath);
  try {
    const matches = matchRules(store.listRules(), idOrPrefix);
    if (matches.length !== 1) {
      return { lines: [matches.length === 0 ? `  No rule matches "${idOrPrefix}".` : `  "${idOrPrefix}" matches ${matches.length} rules; use more characters.`], ok: false };
    }
    const rule = matches[0]!;
    if (rule.confirmedByUser) return { lines: [`  Already confirmed: ${rule.text}`], ok: true };
    // A proposed rule (from PR reviews) is off until you say it's yours.
    store.upsertRule({ ...rule, confirmedByUser: true, active: true });
    return { lines: [`  Confirmed: ${rule.text}`], ok: true };
  } finally {
    store.close();
  }
}

const withText = (store: Parameters<typeof forgottenRules>[0]): Rule[] => forgottenRules(store).flatMap((f) => (f.rule ? [f.rule] : []));

export function forgottenRulesLines(env: CliEnv): string[] {
  if (!existsSync(env.dbPath)) return ["  Nothing deleted."];
  const store = openStore(env.dbPath);
  const rules = withText(store);
  store.close();
  if (rules.length === 0) return ["  Nothing deleted."];
  return [...rules.map((r, i) => `  ${String(i + 1).padStart(2)}. ${r.id.slice(0, 8)}  ${r.text}`), "", "  Bring one back: personify rules restore <number or code>"];
}

/** By its number in `rules --forgotten`, or its code (or a unique start of it). */
export function restoreRule(env: CliEnv, which: string): { lines: string[]; ok: boolean } {
  if (!which) return { lines: ["  Say which one: personify rules --forgotten shows them."], ok: false };
  if (!existsSync(env.dbPath)) return { lines: ["  Nothing deleted."], ok: false };
  const store = openStore(env.dbPath);
  try {
    const rules = withText(store);
    const byPlace = /^\d{1,3}$/.test(which) ? rules[Number(which) - 1] : undefined;
    const matches = byPlace ? [byPlace] : matchRules(rules, which);
    if (matches.length !== 1) return { lines: [matches.length === 0 ? `  Nothing deleted matches "${which}".` : `  "${which}" matches ${matches.length} rules; use more characters.`], ok: false };
    const rule = matches[0]!;
    unforget(store, rule);
    store.upsertRule(rule);
    return { lines: [`  Restored: ${rule.text}`], ok: true };
  } finally {
    store.close();
  }
}
