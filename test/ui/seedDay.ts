/** A day of logged calls, for the screens: a held red line, three steers it only noted, one routine call. */
import type { Store } from "../../src/daemon/store.js";
import type { V3Record } from "../../src/v3/record.js";

export const NOW = new Date(2026, 0, 15, 15, 0);
const at = (h: number, m: number): string => new Date(2026, 0, 15, h, m).toISOString();

export function call(over: Partial<V3Record> & { id: string }): V3Record {
  return {
    kind: "scope",
    repo: "LifeQuest",
    sessionId: "s1",
    ts: at(14, 0),
    context: "edited: src/app.ts",
    features: {},
    options: ["proceed", "check"],
    source: "live",
    weight: 2,
    agent: "claude_code",
    event: "pre_tool",
    outcome: "proceed",
    pCheck: 0.1,
    confidence: 0.9,
    worth: false,
    ...over,
  };
}

export function day(store: Store): void {
  const calls: V3Record[] = [
    call({ id: "v3:held", kind: "git", ts: at(14, 2), context: "ran: git push --force", outcome: "hold", reason: "red line: force push", pCheck: undefined, confidence: undefined, worth: true }),
    call({ id: "v3:steer1", ts: at(14, 9), context: "edited: src/a.ts", outcome: "steer", reason: "would have steered: pushed back on 7 of 8", shadow: true, pCheck: 0.87, confidence: 0.87, choice: "proceed", worth: true }),
    call({ id: "v3:steer2", ts: at(14, 12), context: "edited: src/b.ts", outcome: "steer", reason: "would have steered: pushed back on 7 of 8", shadow: true, pCheck: 0.84, confidence: 0.84, choice: "check", worth: true }),
    call({ id: "v3:fine", ts: at(14, 15), context: "wrote: src/c.ts" }),
    call({ id: "v3:back", kind: "done", ts: at(14, 20), event: "stop", context: "stopped the agent from finishing", outcome: "pre_review", reason: "sent back, you'd likely reject this: no end-to-end run", pCheck: 0.91, confidence: 0.91, worth: true }),
  ];
  for (const c of calls) store.upsertV3(c);
}
