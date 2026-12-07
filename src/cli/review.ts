/**
 * Step 4: show learned rules grouped STRONG / REPO-SPECIFIC / WEAK (edit / delete), then the
 * objection patterns as "Things you've pushed back on before". Rules are edited in memory and
 * only persisted by the caller after this step returns.
 */
import { groupCounts } from "../engine/groups.js";
import { actualOutcome } from "../engine/verdict.js";
import { redactText } from "../ingest/privacy/redact.js";
import type { Decision, DecisionType, Rule, RuleStrength } from "../shared/schema.js";
import type { Prompter } from "./io.js";

const SECTIONS: Array<{ strength: RuleStrength; title: string }> = [
  { strength: "strong", title: "STRONG" },
  { strength: "repo_specific", title: "REPO-SPECIFIC" },
  { strength: "weak", title: "WEAK" },
];

export const MAX_RULE_TEXT = 120;

export function ruleScopeLabel(r: Rule): string {
  switch (r.scope.kind) {
    case "global":
      return "all repos";
    case "repo":
      return `repo: ${r.scope.repo}`;
    case "phase":
      return `${r.scope.phase} work`;
    case "repo_phase":
      return `repo: ${r.scope.repo}, ${r.scope.phase}`;
  }
}

/** Rules in display order (section, then most-seen first). Numbering is stable per render. */
export function orderRules(rules: Rule[]): Rule[] {
  return SECTIONS.flatMap((s) =>
    rules.filter((r) => r.strength === s.strength).sort((a, b) => b.timesSeen - a.timesSeen || a.id.localeCompare(b.id)),
  );
}

export function renderRules(rules: Rule[], edited: ReadonlySet<string> = new Set()): string[] {
  const ordered = orderRules(rules);
  const lines: string[] = [];
  let n = 0;
  for (const s of SECTIONS) {
    const inSection = ordered.filter((r) => r.strength === s.strength);
    lines.push(`  ${s.title}${inSection.length === 0 ? "  (none)" : ""}`);
    for (const r of inSection) {
      n++;
      lines.push(`   ${String(n).padStart(2)}. ${r.text}`);
      const cond = r.conditions?.length ? ` · ${r.conditions.join("; ")}` : "";
      lines.push(`       ${ruleScopeLabel(r)} · ${r.decisionType} · seen ${r.timesSeen}×${cond}${edited.has(r.id) ? " · edited by you" : r.confirmedByUser ? " · confirmed by you" : ""}`);
    }
  }
  return lines;
}

const trunc = (s: string, n: number): string => (s.length <= n ? s : s.slice(0, n - 1) + "…");

export interface PushbackPattern {
  type: DecisionType;
  count: number;
  examples: string[];
}

export interface Pushback {
  total: number;
  /** Stopped or rejected an action in progress. */
  actions: number;
  /** Corrected a result after the fact. */
  results: number;
  patterns: PushbackPattern[];
}

/** Objection patterns from history: where the user rejected what the agent did, by decision type. */
export function pushbackPatterns(decisions: Decision[]): Pushback {
  const byType = new Map<DecisionType, Decision[]>();
  for (const d of decisions) {
    const o = actualOutcome(d);
    if (o.kind === "verdict" && o.verdict === "reject") {
      (byType.get(d.type) ?? byType.set(d.type, []).get(d.type)!).push(d);
    }
  }
  const counts = groupCounts(decisions);
  const patterns = [...byType]
    .map(([type, ds]): PushbackPattern => {
      const seen = new Set<string>();
      const examples: string[] = [];
      for (const d of ds) {
        const o = actualOutcome(d);
        const proposed = d.proposed ? redactText(d.proposed).replace(/\s+/g, " ").trim() : "";
        const instead = o.kind === "verdict" && o.instead ? redactText(o.instead).replace(/\s+/g, " ").trim() : "";
        if (!proposed) continue;
        const ex = instead ? `${trunc(proposed, 60)}  →  you wanted: ${trunc(instead, 60)}` : trunc(proposed, 80);
        const key = ex.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        examples.push(ex);
        if (examples.length >= 2) break;
      }
      return { type, count: ds.length, examples };
    })
    .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
  return { total: counts.action + counts.result, actions: counts.action, results: counts.result, patterns };
}

export function renderPushback(p: Pushback): string[] {
  const lines = ["  Things you've pushed back on before"];
  if (p.total === 0) {
    lines.push("    Nothing yet. Personify will notice as you work.");
    return lines;
  }
  lines.push(`    ${p.total} time${p.total === 1 ? "" : "s"} in your history: ${p.actions} stopping or rejecting an action, ${p.results} correcting a result.`);
  for (const pt of p.patterns.slice(0, 6)) {
    lines.push(`    - ${pt.type.replace(/_/g, " ")}: ${pt.count}×`);
    for (const ex of pt.examples) lines.push(`        e.g. ${ex}`);
  }
  return lines;
}

/** Interactive loop. Returns the edited list. `e N` edits (confirms), `c N` confirms, `d N` deletes.
 * Enter only KEEPS the remaining rules; it never marks them confirmed. */
export async function reviewRules(io: Prompter, initial: Rule[]): Promise<Rule[]> {
  let rules = [...initial];
  const edited = new Set<string>();
  let showList = true;
  if (rules.length === 0) {
    io.print("  No rules learned yet.");
    return rules;
  }
  for (;;) {
    if (showList) {
      for (const l of renderRules(rules, edited)) io.print(l);
      io.print();
    }
    showList = true;
    const ans = await io.ask("Review:  `e N` edit · `c N` confirm · `d N` delete · Enter to keep the rest unconfirmed:");
    if (ans === "") break;
    const m = /^(e|c|d|edit|confirm|delete)\s+(\d+)$/i.exec(ans);
    const ordered = orderRules(rules);
    const target = m ? ordered[Number(m[2]) - 1] : undefined;
    if (!m || !target) {
      io.print("  Try `e 2` to edit rule 2, `c 2` to confirm it, `d 3` to delete rule 3, or press Enter.");
      showList = false;
      continue;
    }
    if (m[1]!.toLowerCase().startsWith("c")) {
      rules = rules.map((r) => (r.id === target.id ? { ...r, confirmedByUser: true } : r));
      io.print("  Confirmed.");
      showList = false;
    } else if (m[1]!.toLowerCase().startsWith("d")) {
      rules = rules.filter((r) => r.id !== target.id);
      io.print("  Deleted.");
    } else {
      const text = redactText((await io.ask(`New text for rule ${m[2]} (Enter to keep):`)).replace(/\s+/g, " ").trim()).slice(0, MAX_RULE_TEXT);
      if (text) {
        rules = rules.map((r) => (r.id === target.id ? { ...r, text, confirmedByUser: true } : r));
        edited.add(target.id);
      }
      io.print(text ? "  Updated." : "  Kept as is.");
    }
    if (rules.length === 0) {
      io.print("  No rules left.");
      return rules;
    }
  }
  return rules;
}
