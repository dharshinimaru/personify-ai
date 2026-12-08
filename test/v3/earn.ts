import type { Store } from "../../src/daemon/store.js";
import type { DecisionKind } from "../../src/v3/taxonomy.js";
import { modeKey } from "../../src/v3/trust.js";

/** The user turned this kind on, and it earned it: 40 reviewed calls it was sure of and got right. */
export function earnKind(store: Store, kind: DecisionKind, repo: string, context = "ran: mv src/a.ts src/b.ts"): void {
  for (let i = 0; i < 40; i++) {
    store.upsertV3({ id: `earned-${kind}-${i}`, kind, repo, ts: new Date(Date.UTC(2026, 0, 2, i)).toISOString(), context, features: {}, options: ["proceed", "check"], choice: "check", source: "review", weight: 3, pCheck: 0.97 });
  }
  store.setBehaviourMode(modeKey(kind), "", "auto");
}
