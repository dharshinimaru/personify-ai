/** A rule's text reduced to what it means, for telling two wordings of one rule apart. Pure. */

const SYNONYMS: Record<string, string> = {
  confirm: "ask", check: "ask", verify: "ask", prompt: "ask", delet: "delete", remov: "delete", rm: "delete", erase: "delete",
};
const STOP = new Set(["a", "an", "the", "to", "of", "for", "before", "first", "any", "all", "on", "in", "with", "and", "or", "is", "be", "it", "that", "this", "when", "you", "user", "me", "my"]);

export function tokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (!raw || STOP.has(raw)) continue;
    const stem = raw.replace(/(?:ing|ed|es|s)$/, "");
    out.add(SYNONYMS[stem] ?? SYNONYMS[raw] ?? stem);
  }
  return out;
}

export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}
