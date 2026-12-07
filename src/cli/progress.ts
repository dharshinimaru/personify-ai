/** Where a kind of prompt stands, in plain words: used by the end of setup and by `personify status`. */
import { blockedOnlyByLive, NEVER_AUTO, promotionStatus, type Gates, type PermissionRecord, type TypeStatus } from "../daemon/autoAnswer.js";
import type { Store } from "../daemon/store.js";
import { gatesFor, trustLevel } from "../daemon/trust.js";
import type { DecisionType } from "../shared/schema.js";

export interface LeadType {
  type: DecisionType;
  status: TypeStatus;
  gates: Gates;
}

/**
 * The kind of permission prompt to talk about: the one your prompts mostly are (the most answers seen),
 * `ask_or_proceed` when none has any. Which kind a command is depends on the command, so a fixed name
 * would show someone who mostly runs package scripts no progress at all.
 */
export function leadType(records: PermissionRecord[], store: Store, types: DecisionType[]): LeadType | undefined {
  return types
    .filter((t) => !NEVER_AUTO.has(t) && trustLevel(store, t) !== "always_me")
    .map((type): LeadType => {
      const gates = gatesFor(trustLevel(store, type));
      return { type, gates, status: promotionStatus(records, type, gates) };
    })
    .sort((a, b) => b.status.labelled - a.status.labelled || Number(b.type === "ask_or_proceed") - Number(a.type === "ask_or_proceed"))[0];
}

/**
 * How many more prompts, from `promotionStatus(...).missing`. `liveOnly`: your history covers the rest,
 * so only prompts you answer from now on are missing. null when no count would help (it needs to get
 * more answers right, not just more answers).
 */
export function stillNeeded(s: TypeStatus, gates: Gates): { n: number; liveOnly: boolean } | null {
  if (s.ready) return null;
  const count = (re: RegExp): number => Number(s.missing.map((m) => re.exec(m)?.[1]).find(Boolean) ?? 0);
  const live = count(/^(\d+) more live prompts/);
  if (blockedOnlyByLive(s)) return { n: live || gates.minLive - s.liveShadow, liveOnly: true };
  const n = Math.max(count(/^(\d+) more answered prompts/), live);
  return n > 0 ? { n, liveOnly: false } : null;
}

export function neededSentence(s: TypeStatus, gates: Gates): string {
  const need = stillNeeded(s, gates);
  if (!need) return "It isn't sure enough yet, and keeps learning as you answer prompts.";
  const prompts = need.n === 1 ? "prompt" : "prompts";
  return need.liveOnly
    ? `It needs about ${need.n} more ${prompts} you answer yourself before it can help.`
    : `It needs about ${need.n} more answered ${prompts} before it can help.`;
}
