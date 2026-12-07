import type { Domain, Question, RawScore } from "../../shared/decision.js";

export const WHY_MAX = 140;

/** The label of the option the engine favors most strongly across all questions. */
export function chosenLabel(questions: Record<string, Question>, raw: Record<string, RawScore>): string | null {
  let best: { p: number; label: string } | null = null;
  for (const name of Object.keys(questions)) {
    const r = raw[name];
    if (!r) continue;
    let p: number;
    let label: string;
    if (r.type === "noul") {
      p = Math.max(r.p, 1 - r.p);
      label = r.p >= 0.5 ? "yes" : "no";
    } else {
      const top = Object.entries(r.distribution).reduce((a, b) => (b[1] > a[1] ? b : a));
      p = top[1];
      label = top[0];
    }
    if (!best || p > best.p) best = { p, label };
  }
  return best ? best.label : null;
}

/**
 * The only way a `why` is produced. Built from (a) verified user-state preference texts that supported the
 * answer and (b) the chosen option label — never from caller state or context, never from model text.
 * Always ≤ WHY_MAX characters.
 */
export function buildWhy(domain: Domain, supporting: string[], label: string | null): string {
  if (supporting.length === 0 || label === null) return `Based on your past decisions in ${domain}.`;
  const l = label.length > 30 ? `${label.slice(0, 29)}…` : label;
  const why = `Chose "${l}": ${supporting.join("; ")}`;
  return why.length > WHY_MAX ? `${why.slice(0, WHY_MAX - 1)}…` : why;
}
