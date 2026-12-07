/**
 * Per category (and repo) trust: the user's dial. "auto" lets a category earn auto with fewer
 * samples, "ask" is the normal bar, "always_me" never goes to auto. Nothing here switches anything on.
 */
import type { DecisionType, TrustLevel } from "../shared/schema.js";
import type { Store } from "./store.js";
import { NEVER_AUTO, PROMOTION, TRUSTED_GATES, type Gates } from "./autoAnswer.js";

export function trustLevel(store: Pick<Store, "listTrust">, category: DecisionType, repo?: string): TrustLevel {
  if (NEVER_AUTO.has(category)) return "always_me";
  const rows = store.listTrust().filter((t) => t.category === category);
  const everywhere = rows.find((t) => t.repo === "");
  // "Always me" for the category holds in every repo.
  if (everywhere?.level === "always_me") return "always_me";
  return (repo ? rows.find((t) => t.repo === repo) : undefined)?.level ?? everywhere?.level ?? "ask";
}

export const gatesFor = (level: TrustLevel): Gates => (level === "auto" ? TRUSTED_GATES : PROMOTION);
