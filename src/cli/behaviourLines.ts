/** How the three behaviours stand, for `personify status` and `personify auto`. */
import { BEHAVIOUR_KEYS, keyLabel, parseBehaviourKey } from "../engine/behaviour/keys.js";
import { behaviourMode, behaviourRepos, behaviourStatus, isLabelled, type BehaviourStatus } from "../engine/behaviour/ledger.js";
import type { Store } from "../daemon/store.js";

const num = (x: number | null): string => (x === null ? "n/a" : x.toFixed(3));

/** The permission gates talk about prompts; these are cases of any kind. */
export const missingWords = (s: Pick<BehaviourStatus, "missing">): string => s.missing.join(", ").replace(/answered prompts/g, "checked cases").replace(/live prompts/g, "live cases");

export function behaviourStateLines(store: Store): string[] {
  const lines: string[] = [];
  for (const name of BEHAVIOUR_KEYS) {
    const { behaviour, category } = parseBehaviourKey(name)!;
    const records = store.listBehaviour({ behaviour, category });
    const s = behaviourStatus(store, name);
    const on = store.listBehaviourModes().filter((m) => m.name === name && m.mode === "auto");
    const mode = on.length === 0 ? "off" : on.some((m) => m.repo === "") ? "ON" : `ON in ${on.map((m) => m.repo).join(", ")}`;
    const precision = s.precision === null ? "n/a" : `${Math.round(s.precision * 100)}% (${s.rightWhenActing} of ${s.wouldAct})`;
    lines.push(`    ${keyLabel(name).padEnd(32)} ${mode.padEnd(4)} ${records.length} guessed, ${records.filter(isLabelled).length} checked, right ${precision}, Brier ${num(s.brier)}, ECE ${num(s.ece)}`);
    if (behaviourMode(store, name) === "auto") continue;
    if (s.ready) lines.push(`      READY: \`personify auto on ${name}\``);
    else {
      const readyIn = behaviourRepos(store, name).filter((r) => behaviourMode(store, name, r) !== "auto" && behaviourStatus(store, name, r).ready);
      for (const r of readyIn) lines.push(`      READY in ${r}: \`personify auto on ${name} --repo ${r}\``);
      if (records.length && !readyIn.length) lines.push(`      not ready: ${missingWords(s)}`);
    }
  }
  return lines;
}
