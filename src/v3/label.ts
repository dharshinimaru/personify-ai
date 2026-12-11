/**
 * The user's next message labels what the agent did before it: pushed back (correction, redirect,
 * interrupt, "less autonomy") → check; anything else → the choice stood → proceed.
 */
import { classifyReaction } from "../cli/choices.js";
import type { Store } from "../daemon/store.js";
import type { Episode } from "../ingest/episodes.js";
import { firmWord, withPersonOption } from "../persona/situation.js";
import type { Strength } from "../persona/types.js";
import { signature } from "./model.js";
import { OPT_CHECK, OPT_PROCEED, SOURCE_WEIGHT, type V3Record } from "./record.js";

const PUSHBACK = new Set(["interrupt", "correction", "redirect"]);

export function reactionTo(prompt: unknown): "proceed" | "check" | undefined {
  if (typeof prompt !== "string" || !prompt.trim()) return undefined;
  const e = { sessionId: "", repo: "", cwd: "", start: "", goal: "", redirections: [], actions: [], asks: [], finalText: "", next: prompt } as Episode;
  const r = classifyReaction(e);
  if (!r) return undefined;
  return PUSHBACK.has(r.outcome) ? OPT_CHECK : OPT_PROCEED;
}

/** Answered this fast, there was no second thought; this slow, there was (only known when you answered after the agent stopped). */
export const IMMEDIATE_S = 20;
export const HESITATED_S = 180;
const AWAY_S = 600;

/** How firmly: how long you took after the agent stopped, and the words you used. */
function strengthOf(prompt: string, stopAt: string | undefined, now: string | undefined): Strength {
  const s = stopAt && now ? Math.round((Date.parse(now) - Date.parse(stopAt)) / 1000) : undefined;
  const words = firmWord(prompt);
  return {
    // A long gap is time away from the desk, not hesitation.
    ...(s !== undefined && s >= 0 && s < AWAY_S ? { answerSeconds: s, ...(s <= IMMEDIATE_S ? { pace: "immediate" as const } : s >= HESITATED_S ? { pace: "hesitated" as const } : {}) } : {}),
    ...(words ? { words } : {}),
  };
}

/** Earlier corrections of the same thing. */
const repeatsOf = (store: Store, r: V3Record): number => {
  const sig = signature(r.kind, r.context);
  return store.listV3({ kind: r.kind }).filter((x) => x.id !== r.id && x.choice === OPT_CHECK && x.sessionId !== r.sessionId && signature(x.kind, x.context) === sig).length;
};

/** Labels the session's still-open live calls from the user's new message. Returns how many. */
export function labelPending(store: Store, sessionId: string, prompt: unknown, learned: (r: V3Record) => void = () => undefined, now?: string, stopAt?: string): number {
  const side = reactionTo(prompt);
  if (!side) return 0;
  const open = store
    .listV3({ sessionId, source: "live" })
    .filter((r) => r.choice === undefined && r.event !== "session_start" && r.event !== "prompt_submit" && r.event !== "pre_compact" && r.pCheck !== undefined && !(r.outcome === "steer" && /drift/.test(r.reason ?? "")));
  // One reaction is one lesson per kind, however many tool calls the turn had: the weight is shared.
  const per = new Map<string, number>();
  const group = (r: V3Record): string => `${r.kind}${r.features.prereview ? ":pre" : ""}`;
  for (const r of open) per.set(group(r), (per.get(group(r)) ?? 0) + 1);
  const turn = open[0]?.ts ?? "";
  const words = typeof prompt === "string" ? prompt.slice(0, 600) : "";
  const strength = strengthOf(words, stopAt, now);
  for (const r of open) {
    const repeats = side === OPT_CHECK ? repeatsOf(store, r) : 0;
    const next: V3Record = withPersonOption({ ...r, choice: side, weight: SOURCE_WEIGHT.live / per.get(group(r))!, features: { ...r.features, turn }, strength: { ...r.strength, ...strength, ...(repeats ? { repeats } : {}) } }, words);
    // Minutes from hand-off to their next action on that work.
    if (r.features.prereview && now) next.features.minutes = Math.max(0, Math.round((Date.parse(now) - Date.parse(r.ts)) / 6000) / 10);
    store.upsertV3(next);
    learned(next);
  }
  return open.length;
}
