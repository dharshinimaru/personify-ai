/**
 * `personify review`: walk the calls worth a look. y = it was right, n = it was wrong (and what you'd have
 * done instead), Enter = skip. Each answer is a "review" record, the heaviest there is; that kind is
 * recalibrated at once; the same correction three times becomes a rule you can confirm.
 */
import { createHash } from "node:crypto";
import type { Prompter } from "../cli/io.js";
import type { Store } from "../daemon/store.js";
import { redactSummary } from "../ingest/decisions.js";
import type { Rule } from "../shared/schema.js";
import { callLine, callsOf, lastSession, needsLook, ordered } from "./log.js";
import { buildModel, predict } from "./model.js";
import { loadRecords, OPT_CHECK, OPT_PROCEED, SOURCE_WEIGHT, type V3Record } from "./record.js";
import { KIND_LABEL, type DecisionKind } from "./taxonomy.js";
import { kindAsType } from "./trust.js";

/** Bumped on every review so a running daemon rebuilds its model. */
export const REVIEW_STAMP = "v3_review_stamp";
export const RULE_AFTER = 3;

const ALTERNATIVES = [
  { num: "1", text: "Just go ahead", side: OPT_PROCEED },
  { num: "2", text: "Take the smaller option", side: OPT_CHECK },
  { num: "3", text: "Ask me first", side: OPT_CHECK },
  { num: "4", text: "Don't do it", side: OPT_CHECK },
];

type Side = "proceed" | "check";

/** Stopped by their own red line, rule or instruction: not a guess, so there is nothing to teach. */
export const byTheirRule = (r: V3Record): boolean => r.pCheck === undefined && /^(red line|blocked:|you said)/.test(r.reason ?? "");

/** Which side Personify took: did it let this through, or stop to have it checked? */
export function sideTaken(r: V3Record): Side {
  if (r.outcome === "proceed") return "proceed";
  if (r.outcome === "pre_review") return (r.pCheck ?? 0) >= 0.5 ? "check" : "proceed";
  return "check";
}

const other = (s: Side): Side => (s === "proceed" ? "check" : "proceed");

export function applyReview(store: Pick<Store, "upsertV3" | "setKv">, r: V3Record, verdict: "right" | "wrong", alt?: { text: string; side?: string }): V3Record {
  const took = sideTaken(r);
  const choice = verdict === "right" ? took : (alt?.side ?? other(took));
  const next: V3Record = {
    ...r,
    source: "review",
    weight: SOURCE_WEIGHT.review,
    choice,
    verdict,
    ...(verdict === "wrong" && alt?.text ? { alt: redactSummary(alt.text, 120) } : {}),
  };
  store.upsertV3(next);
  store.setKv(REVIEW_STAMP, `${new Date().toISOString()}-${Math.random().toString(36).slice(2, 6)}`);
  return next;
}

const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").replace(/[.!]+$/, "").trim();
export const ruleId = (kind: DecisionKind, repo: string | undefined, alt: string): string => `v3r-${createHash("sha1").update(`${kind}|${repo ?? ""}|${norm(alt)}`).digest("hex").slice(0, 12)}`;

const GENERIC: Record<string, (kind: DecisionKind) => string> = {
  "just go ahead": (k) => `For ${KIND_LABEL[k]}, don't hold back or ask: go ahead.`,
  "take the smaller option": (k) => `For ${KIND_LABEL[k]}, take the smaller option.`,
  "ask me first": (k) => `Ask before deciding on ${KIND_LABEL[k]}.`,
  "don't do it": (k) => `Don't make ${KIND_LABEL[k]} changes unasked.`,
};

/** The same correction (kind, repo, what you'd have done) RULE_AFTER times, with no rule for it yet. */
export function candidateRule(store: Pick<Store, "listV3" | "listRules">, r: V3Record, now = new Date()): Rule | undefined {
  if (r.verdict !== "wrong" || !r.alt) return undefined;
  const same = store.listV3({ kind: r.kind, source: "review" }).filter((x) => x.verdict === "wrong" && x.alt && norm(x.alt) === norm(r.alt!) && x.repo === r.repo);
  if (same.length < RULE_AFTER) return undefined;
  const id = ruleId(r.kind, r.repo, r.alt);
  if (store.listRules().some((x) => x.id === id)) return undefined;
  const generic = GENERIC[norm(r.alt)];
  const text = generic ? generic(r.kind) : `For ${KIND_LABEL[r.kind]}: ${r.alt}`;
  return {
    id,
    text,
    decisionType: kindAsType(r.kind),
    scope: r.repo ? { kind: "repo", repo: r.repo } : { kind: "global" },
    timesSeen: same.length,
    strength: r.repo ? "repo_specific" : "weak",
    lastSeen: now.toISOString(),
    sourceDecisionIds: same.map((x) => x.id),
    confirmedByUser: false,
    active: false,
  };
}

/** P(check) for the situation of `r`, from everything labelled now. */
export function recalibrated(store: Pick<Store, "listV3" | "listDecisions" | "listWork" | "listLabels">, r: V3Record): number {
  const model = buildModel(loadRecords(store));
  return predict(model, { kind: r.kind, ...(r.repo ? { repo: r.repo } : {}), context: r.context }).pCheck;
}

export async function reviewSession(store: Store, io: Prompter, sessionId?: string): Promise<number> {
  const id = sessionId && sessionId !== "last" ? sessionId : lastSession(store, true);
  if (!id) {
    io.print("Nothing waiting for review.");
    return 0;
  }
  const items = ordered(callsOf(store, id).filter((r) => needsLook(r) && !byTheirRule(r))).worth;
  if (!items.length) {
    io.print("Nothing waiting for review in that session.");
    return 0;
  }
  io.print(`${items.length} to review. y = right, n = wrong, Enter = skip, q = stop. (Red lines and your own instructions aren't guesses, so they aren't asked about.)`);
  let done = 0;
  for (let i = 0; i < items.length && !io.eof(); i++) {
    const r = items[i]!;
    io.print("");
    io.print(`${i + 1} of ${items.length}`);
    io.print(callLine(r));
    const a = (await io.ask("  right? [y/n/Enter]")).toLowerCase();
    if (a === "q") break;
    if (a !== "y" && a !== "n") continue;
    let alt: { text: string; side?: string } | undefined;
    if (a === "n") {
      io.print(`  What would you have done? ${ALTERNATIVES.map((x) => `${x.num}) ${x.text}`).join("  ")}  or type it`);
      const t = await io.ask("  >");
      const picked = ALTERNATIVES.find((x) => x.num === t);
      alt = picked ? { text: picked.text, side: picked.side } : t ? { text: t } : undefined;
    }
    const next = applyReview(store, r, a === "y" ? "right" : "wrong", alt);
    done++;
    io.print(`  Saved. For ${KIND_LABEL[next.kind]} like this it now expects you to want a check ${Math.round(recalibrated(store, next) * 100)}% of the time.`);
    const rule = candidateRule(store, next);
    if (rule) {
      store.upsertRule(rule);
      if (await io.confirm(`  You've said this ${rule.timesSeen} times. Make it a rule: "${rule.text}"?`)) {
        store.upsertRule({ ...rule, confirmedByUser: true, active: true });
        io.print("  Rule added.");
      } else io.print("  Kept as a suggestion (not active).");
    }
  }
  io.print("");
  io.print(`Reviewed ${done}.`);
  return done;
}
