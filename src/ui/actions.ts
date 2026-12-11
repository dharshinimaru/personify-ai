/**
 * What each logged call was, in the words screens use: held, steered, asked you, answered for you,
 * sent back, let it through. "would have ..." when the kind is still Learning and nothing was sent.
 */
import type { Store } from "../daemon/store.js";
import type { V3Record } from "../v3/record.js";
import { byTheirRule, sideTaken } from "../v3/review.js";

export type Act = "held" | "steered" | "asked you" | "answered for you" | "sent back" | "let it through";

export interface Did {
  act: Act;
  /** Only recorded: nothing reached the agent. */
  would: boolean;
}

const WOULD: Record<Act, string> = {
  held: "would have held",
  steered: "would have steered",
  "asked you": "would have asked",
  "answered for you": "would have answered",
  "sent back": "would have sent back",
  "let it through": "let it through",
};

/** The red line a held call crossed, in plain words. */
export function redLineOf(r: V3Record): string | undefined {
  const m = /^red line: (.+)$/.exec(r.reason ?? "");
  if (!m) return undefined;
  if (/held for the user/.test(m[1]!)) return "your red lines";
  return m[1]!.replace(/^credential access$/, "credentials").replace(/^delete files$/, "deleting files").replace(/^db migration$/, "migration");
}

export function actOf(r: V3Record): Did {
  const would = r.shadow === true;
  if (r.id.endsWith(":answered")) return { act: "answered for you", would: false };
  // Red lines hold in every arm.
  if (r.outcome === "hold" && redLineOf(r)) return { act: "held", would: false };
  if (r.id.endsWith(":sentback")) return { act: "sent back", would };
  if (r.outcome === "pre_review") {
    if (!would) return { act: "sent back", would };
    return (r.pCheck ?? 0) >= 0.5 ? { act: "sent back", would } : { act: "let it through", would: false };
  }
  // The judge tool telling the agent no is a steer.
  if (r.outcome === "hold") return { act: "steered", would };
  if (r.outcome === "steer") return { act: "steered", would };
  if (r.outcome === "ask") return { act: "asked you", would };
  return { act: "let it through", would: false };
}

export const actWords = (d: Did): string => (d.would ? WOULD[d.act] : d.act);

/** A call on something the agent did: not session bookkeeping, not a reminder of the task. */
export function isCall(r: V3Record): boolean {
  if (!r.outcome || r.id.endsWith(":drift")) return false;
  return !(r.outcome === "proceed" && (r.event === "session_start" || r.event === "prompt_submit" || r.event === "pre_compact"));
}

/** Did what you then did match the side it took? Undefined until you've done something. */
export function agreed(r: V3Record): boolean | undefined {
  if (r.verdict) return r.verdict === "right";
  if (r.choice !== "proceed" && r.choice !== "check") return undefined;
  return r.choice === sideTaken(r);
}

export const startOfDay = (now: Date): Date => new Date(now.getFullYear(), now.getMonth(), now.getDate());

export const callsSince = (store: Pick<Store, "listV3">, since: Date): V3Record[] => store.listV3({ since: since.toISOString() }).filter(isCall);

export const TO_CHECK_DAYS = 7;
export const TO_CHECK_MAX = 10;

const doubt = (r: V3Record): number => (r.unsure ? 1 : 0) + (1 - (r.confidence ?? 1));

/**
 * The cards `personify review` deals: calls from the last week worth your eye, most doubtful first,
 * the same thing only once. Red lines and your own instructions aren't guesses, so they aren't asked.
 */
export function toCheck(store: Pick<Store, "listV3">, now: Date = new Date()): V3Record[] {
  const since = new Date(now.getTime() - TO_CHECK_DAYS * 86_400_000);
  const open = callsSince(store, since)
    .filter((r) => r.worth === true && r.verdict === undefined && !r.condition && !byTheirRule(r) && !r.id.endsWith(":answered") && r.event !== "prompt_submit")
    .sort((a, b) => doubt(b) - doubt(a) || b.ts.localeCompare(a.ts));
  const seen = new Set<string>();
  return open
    .filter((r) => {
      const key = `${r.kind}|${r.context}|${actOf(r).act}`;
      return !seen.has(key) && Boolean(seen.add(key));
    })
    .slice(0, TO_CHECK_MAX);
}
