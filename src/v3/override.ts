/**
 * "ignore personify" / "do it anyway": what it last stopped in that turn is let through once, and its
 * stop is recorded as wrong. Credential holds can't be waved through this way.
 */
import type { Store } from "../daemon/store.js";
import { actOf } from "../ui/actions.js";
import { withPersonOption } from "../persona/situation.js";
import type { V3Record } from "./record.js";
import { applyReview, byTheirRule } from "./review.js";

const OVERRIDE = /\b(?:ignore|override|skip|disregard) personify\b|\b(?:do it|go ahead|run it) anyway\b/i;

export const saysOverride = (prompt: unknown): boolean => typeof prompt === "string" && OVERRIDE.test(prompt);

const STOPS = new Set(["held", "steered", "asked you", "sent back"]);

export interface Overridden {
  record: V3Record;
  /** Credentials stay held. */
  refused: boolean;
}

/** The newest thing actually sent to the agent since the user's previous message, now recorded as wrong. */
export function overrideLast(store: Store, sessionId: string, learned: (r: V3Record) => void = () => undefined): Overridden | undefined {
  const calls = store.listV3({ sessionId }).filter((r) => r.outcome !== undefined);
  const since = calls.map((r) => r.event).lastIndexOf("prompt_submit");
  const stops = calls.slice(since + 1).filter((r) => {
    const d = actOf(r);
    return STOPS.has(d.act) && !d.would && !r.id.endsWith(":drift");
  });
  // "do it anyway" is about an action: a held or steered one wins over the later "you're not done".
  const last = stops.filter((r) => r.event !== "stop").at(-1) ?? stops.at(-1);
  if (!last) return undefined;
  if (/credential/.test(last.reason ?? "") || last.context.includes("credential")) return { record: last, refused: true };
  if (byTheirRule(last)) {
    // Their own rule, not a guess: noted as overridden, nothing to train on.
    store.upsertV3({ ...last, verdict: "wrong", alt: "Just go ahead", overridden: true, ...(last.choices ? { choices: { ...last.choices, person: last.choices.agent } } : {}) });
  } else learned(applyReview(store, { ...last, overridden: true }, "wrong", { text: "Just go ahead", side: "proceed" }));
  return { record: last, refused: false };
}
