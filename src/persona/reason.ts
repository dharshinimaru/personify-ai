/**
 * Asking for the person's own reason, rarely: on a wrong answer, now and then on a right one, and once
 * after they overrode or corrected something Personify did. Always optional. The words stay on this
 * machine unless they separately said yes to sharing them.
 */
import { createHash } from "node:crypto";
import type { Prompter } from "../cli/io.js";
import type { Store } from "../daemon/store.js";
import { isForgotten } from "../engine/forgotten.js";
import { redactSummary } from "../ingest/decisions.js";
import type { Rule } from "../shared/schema.js";
import { actOf } from "../ui/actions.js";
import { labelOfKind } from "../ui/words.js";
import type { V3Record } from "../v3/record.js";
import { reactionTo } from "../v3/label.js";
import { kindAsType } from "../v3/trust.js";
import { conditionInReason } from "./conditions.js";
import { firmWord } from "./situation.js";

export const WHY_PROMPT = "Why? (a few words, Enter to skip)";
/** Every wrong answer, and about one in this many answered cards. */
export const WHY_EVERY = 8;
export const WHY_PER_SESSION = 3;
export const REASON_RULE_AFTER = 3;
const CARDS_KEY = "why_cards";
const PENDING_KEY = "why_pending";
const ASKED_KEY = "why_asked_at";
const DAY_MS = 86_400_000;
const PENDING_DAYS = 7;

/** One review sitting: call for each answered card; true when this one gets the question. */
export function whyAsker(store: Pick<Store, "getKv" | "setKv">): (wrong: boolean) => boolean {
  let asked = 0;
  return (wrong) => {
    const n = (Number(store.getKv(CARDS_KEY)) || 0) + 1;
    store.setKv(CARDS_KEY, String(n));
    if (asked >= WHY_PER_SESSION || !(wrong || n % WHY_EVERY === 0)) return false;
    asked++;
    return true;
  };
}

/** Keeps their reason on the record. A reason that names a condition also becomes one. */
export function saveWhy(store: Pick<Store, "getV3" | "upsertV3" | "setKv">, id: string, words: string, now: Date = new Date()): V3Record | undefined {
  const text = redactSummary(words, 200);
  const r = store.getV3(id);
  if (!r || !text) return undefined;
  const at = now.toISOString();
  const condition = r.condition ?? conditionInReason(words, at);
  const firm = firmWord(words);
  const next: V3Record = { ...r, why: text, whyAt: at, ...(condition ? { condition } : {}), ...(firm ? { strength: { ...r.strength, words: firm } } : {}) };
  store.upsertV3(next);
  if (condition) store.setKv("v3_review_stamp", `${at}-why`);
  return next;
}

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9 ]+/g, "").replace(/\s+/g, " ").trim();

/** The same reason, for the same kind in the same repo, enough times: a rule they can confirm. */
export function reasonRule(store: Pick<Store, "listV3" | "listRules" | "getKv">, r: V3Record, now: Date = new Date()): Rule | undefined {
  if (!r.why || !norm(r.why)) return undefined;
  const same = store.listV3({ kind: r.kind }).filter((x) => x.why && norm(x.why) === norm(r.why!) && x.repo === r.repo);
  if (same.length < REASON_RULE_AFTER) return undefined;
  const id = `why-${createHash("sha1").update(`${r.kind}|${r.repo ?? ""}|${norm(r.why)}`).digest("hex").slice(0, 12)}`;
  if (store.listRules().some((x) => x.id === id)) return undefined;
  const text = `For ${labelOfKind(r.kind).toLowerCase()}: ${r.why}`;
  const scope = r.repo ? { kind: "repo" as const, repo: r.repo } : { kind: "global" as const };
  if (isForgotten(store, { id, text, scope })) return undefined;
  return { id, text, decisionType: kindAsType(r.kind), scope, timesSeen: same.length, strength: r.repo ? "repo_specific" : "weak", lastSeen: now.toISOString(), sourceDecisionIds: same.map((x) => x.id), confirmedByUser: false, active: false };
}

/** Offers the rule a repeated reason points to. Nothing is active until they say yes. */
export async function offerReasonRule(store: Store, io: Prompter, r: V3Record, indent = "", now: Date = new Date()): Promise<boolean> {
  const rule = reasonRule(store, r, now);
  if (!rule) return false;
  store.upsertRule(rule);
  if (await io.confirm(`${indent}You've given this reason ${rule.timesSeen} times. Make it a rule: "${rule.text}"?`)) {
    store.upsertRule({ ...rule, confirmedByUser: true, active: true });
    io.print(`${indent}Rule added.`);
  } else io.print(`${indent}Kept as a suggestion (not active).`);
  return true;
}

// ─── the one follow-up ──────────────────────────────────────────────

export interface Pending {
  id: string;
  at: string;
  how: "override" | "correction";
}

export function setPending(store: Pick<Store, "setKv">, p: Pending): void {
  store.setKv(PENDING_KEY, JSON.stringify(p));
}

/** They corrected the agent right after Personify held, steered or asked: worth one question later. */
export function noteCorrection(store: Pick<Store, "listV3" | "setKv">, sessionId: string, prompt: unknown, now: string): void {
  try {
    if (reactionTo(prompt) !== "check") return;
    const calls = store.listV3({ sessionId }).filter((r) => r.outcome !== undefined);
    const since = calls.map((r) => r.event).lastIndexOf("prompt_submit");
    const acted = calls.slice(since + 1).filter((r) => {
      const d = actOf(r);
      return !d.would && d.act !== "let it through" && d.act !== "answered for you" && !r.id.endsWith(":drift");
    });
    const last = acted.at(-1);
    if (last) setPending(store, { id: last.id, at: now, how: "correction" });
  } catch {
    /* only a question we might ask */
  }
}

const quoted = (r: V3Record): string => {
  const what = r.context === "stopped the agent from finishing" || r.event === "stop" ? "done" : r.context.replace(/^(ran|edited|wrote|deleted): /, "");
  return what.length > 60 ? `${what.slice(0, 59)}…` : what;
};

export function pendingQuestion(store: Pick<Store, "getKv" | "getV3">, now: Date = new Date()): { pending: Pending; text: string } | undefined {
  try {
    const p = JSON.parse(store.getKv(PENDING_KEY) || "null") as Pending | null;
    if (!p || now.getTime() - Date.parse(p.at) > PENDING_DAYS * DAY_MS) return undefined;
    if (now.getTime() - Date.parse(store.getKv(ASKED_KEY) || "1970-01-01T00:00:00Z") < DAY_MS) return undefined;
    const r = store.getV3(p.id);
    if (!r || r.why) return undefined;
    const text = p.how === "override" ? `Last time you let "${quoted(r)}" through. Why? (Enter to skip)` : `Last time you corrected your agent after Personify stepped in on "${quoted(r)}". Why? (Enter to skip)`;
    return { pending: p, text };
  } catch {
    return undefined;
  }
}

/** Asked at most once a day, once per thing. Closed input leaves it for another time. */
export async function askPendingWhy(io: Prompter, store: Store, now: Date = new Date()): Promise<boolean> {
  const q = pendingQuestion(store, now);
  if (!q) return false;
  const words = await io.ask(q.text);
  if (io.eof()) return false;
  store.setKv(PENDING_KEY, "");
  store.setKv(ASKED_KEY, now.toISOString());
  const saved = words ? saveWhy(store, q.pending.id, words, now) : undefined;
  if (saved) {
    io.print("Noted.");
    await offerReasonRule(store, io, saved, "", now);
  }
  return true;
}
