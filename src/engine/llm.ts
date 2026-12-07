/**
 * Tiny LLM seam. Everything in the engine takes an LlmClient so tests can inject a mock.
 *
 * The only real client is the local one (localLlm.ts). Callers pass LOCAL_MODEL as a label; the local
 * client ignores it and uses the one configured model. Callers catch errors.
 */
export interface LlmClient {
  /** The model actually answering, when it differs from the `model` callers pass (e.g. a local model). */
  readonly name?: string;
  complete(args: { model: string; system: string; user: string; maxTokens: number }): Promise<string>;
}

/** The label product code passes as `model`: whatever model is running on this machine. */
export const LOCAL_MODEL = "local";

/** Extract JSON from model text: strips ```json fences, takes first balanced {...} or [...]. Never throws. */
export function parseJsonLoose(text: string): unknown {
  try {
    if (typeof text !== "string") return undefined;
    let s = text.trim();
    const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
    if (fence?.[1]) s = fence[1].trim();
    try {
      return JSON.parse(s);
    } catch {
      /* fall through to block search */
    }
    for (let start = s.search(/[[{]/); start >= 0; ) {
      const end = balancedEnd(s, start);
      if (end > 0) {
        try {
          return JSON.parse(s.slice(start, end + 1));
        } catch {
          /* not JSON (e.g. a bracketed aside); try the next candidate */
        }
      }
      const next = s.slice(start + 1).search(/[[{]/);
      start = next < 0 ? -1 : start + 1 + next;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Index of the bracket closing the one at `start` (string-aware), or -1. */
function balancedEnd(s: string, start: number): number {
  const open = s[start]!;
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return i;
  }
  return -1;
}

/** Token cap for a brief score: a number and a few rule numbers. */
export const BRIEF_MAX_TOKENS = 40;

/**
 * Rule ids from a score reply. Brief replies cite rules by their number in the prompt (1-based), so the
 * model doesn't spend its time writing out long ids; full ids are still accepted.
 */
export function citedRuleIds(o: Record<string, unknown>, rules: { id: string }[]): string[] {
  const ids = new Set(rules.map((r) => r.id));
  const cited = [...(Array.isArray(o.rules) ? o.rules : []), ...(Array.isArray(o.ruleIds) ? o.ruleIds : [])];
  const out = cited.flatMap((x) => {
    if (typeof x === "string" && ids.has(x)) return [x];
    const r = Number.isInteger(Number(x)) ? rules[Number(x) - 1] : undefined;
    return r ? [r.id] : [];
  });
  return [...new Set(out)];
}
