/** Where a kind of prompt stands, in plain words: used by the end of setup and by `personify status`. */
import { blockedOnlyByLive, type Gates, type TypeStatus } from "../daemon/autoAnswer.js";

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
