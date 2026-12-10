import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureShadowMode } from "../../src/cli/init.js";
import type { CliEnv } from "../../src/cli/env.js";
import { openStore, type Store } from "../../src/daemon/store.js";
import type { DecisionKind } from "../../src/v3/taxonomy.js";

export function setUp(env: CliEnv): Store {
  const store = openStore(env.dbPath);
  ensureShadowMode(store);
  store.saveSettings({ userId: "local", confidenceThreshold: 0.9, preferAskOverGuess: true, redLines: [{ kind: "action", action: "credential_access" }, { kind: "action", action: "force_push" }], escalation: { desktop: true }, shareAnonymousDecisions: false, includedRepos: [] });
  return store;
}

/** `n` reviewed calls of a kind, `right` of them guessed correctly. */
export function calls(store: Store, kind: DecisionKind, n: number, right = n): void {
  for (let i = 0; i < n; i++) {
    store.upsertV3({ id: `${kind}-${i}`, kind, repo: "app", ts: new Date(Date.UTC(2026, 0, 2, i)).toISOString(), context: "ran: x", features: {}, options: ["proceed", "check"], choice: i < right ? "check" : "proceed", source: "review", weight: 3, pCheck: 0.97 });
  }
}

/** 60 answered permission prompts, all approved and all sure. */
export function readyPrompts(env: CliEnv): void {
  const rec = (i: number): object => ({ ts: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), type: "ask_or_proceed", tool: "Bash", p: 0.97, threshold: 0.9, outcome: "accepted", live: false, mode: "default", ...(i < 50 ? { source: "replay" } : {}) });
  writeFileSync(join(env.personifyDir, "permission-log.jsonl"), Array.from({ length: 60 }, (_, i) => JSON.stringify(rec(i))).join("\n") + "\n");
}
