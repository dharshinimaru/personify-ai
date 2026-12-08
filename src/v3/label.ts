/**
 * The user's next message labels what the agent did before it: pushed back (correction, redirect,
 * interrupt, "less autonomy") → check; anything else → the choice stood → proceed.
 */
import { classifyReaction } from "../cli/choices.js";
import type { Store } from "../daemon/store.js";
import type { Episode } from "../ingest/episodes.js";
import { OPT_CHECK, OPT_PROCEED, SOURCE_WEIGHT, type V3Record } from "./record.js";

const PUSHBACK = new Set(["interrupt", "correction", "redirect"]);

export function reactionTo(prompt: unknown): "proceed" | "check" | undefined {
  if (typeof prompt !== "string" || !prompt.trim()) return undefined;
  const e = { sessionId: "", repo: "", cwd: "", start: "", goal: "", redirections: [], actions: [], asks: [], finalText: "", next: prompt } as Episode;
  const r = classifyReaction(e);
  if (!r) return undefined;
  return PUSHBACK.has(r.outcome) ? OPT_CHECK : OPT_PROCEED;
}

/** Labels the session's still-open live calls from the user's new message. Returns how many. */
export function labelPending(store: Store, sessionId: string, prompt: unknown, learned: (r: V3Record) => void = () => undefined, now?: string): number {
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
  for (const r of open) {
    const next: V3Record = { ...r, choice: side, weight: SOURCE_WEIGHT.live / per.get(group(r))!, features: { ...r.features, turn } };
    // Minutes from hand-off to their next action on that work.
    if (r.features.prereview && now) next.features.minutes = Math.max(0, Math.round((Date.parse(now) - Date.parse(r.ts)) / 6000) / 10);
    store.upsertV3(next);
    learned(next);
  }
  return open.length;
}
