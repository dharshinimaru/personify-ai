/**
 * The Proof block in `status` and `report`: how often Personify matches you when it acts, next to a
 * generic agent given your notes (from the last `personify eval`), and your rework rate.
 */
import { rework, reworkLine } from "../engine/behaviour/workLive.js";
import type { Store } from "../daemon/store.js";
import { beatsBaseRate, EVAL_KEY, KIND_LABEL, MIN_CASES, type EvalSummary, type KindResult } from "./evalStats.js";

const pct = (x: number | null): string => `${Math.round((x ?? 0) * 100)}%`;

export function proofLine(k: KindResult): string {
  const name = KIND_LABEL[k.kind].padEnd(38);
  if (!k.enough) return `${name}not enough data yet (${k.n} of ${MIN_CASES} test cases)`;
  const mine = k.personify.acts ? `Matches you ${pct(k.personify.precision)} when it acts (${k.personify.acts})` : `Not sure enough to act on any of ${k.n}`;
  const theirs = k.baseline.acts ? `${pct(k.baseline.precision)} (${k.baseline.acts})` : "never sure enough to act";
  const flat = beatsBaseRate(k) === false ? "; no better yet than guessing your usual answer" : "";
  return `${name}${mine}, a generic agent with your notes ${theirs}${flat}`;
}

function saved(store: Pick<Store, "getKv">): EvalSummary | null {
  try {
    const s = JSON.parse(store.getKv(EVAL_KEY) ?? "null") as EvalSummary | null;
    return s && Array.isArray(s.kinds) ? s : null;
  } catch {
    return null;
  }
}

export function proofLines(store: Pick<Store, "getKv" | "listWork">, now: number = Date.now()): string[] {
  const s = saved(store);
  const lines = s
    ? [`  Proof (on your newest past decisions, measured ${s.ranAt.slice(0, 10)}; \`personify eval\` again to refresh)`, ...s.kinds.map((k) => `    ${proofLine(k)}`)]
    : ["  Proof", "    Not measured yet. `personify eval` compares it with a generic agent that has your notes."];
  return [...lines, `    ${reworkLine(rework(store.listWork(), now))}`];
}
