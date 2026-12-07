/**
 * Context keeper seam (Track B). Builds the text re-injected after compaction.
 *
 * Privacy: output must never contain raw prompt text or code.
 */
import type { Store } from "./store.js";

// TODO: assemble the task goal (store.getTask) + top 5 active rules
// (store.listRules({ activeOnly: true })) for this session. Rules/goal only,
// never raw prompt text.
export function buildReinjectContext(_sessionId: string, _store: Store): string {
  return "personify: context was compacted. Re-anchor on the task goal and the user's active rules. (placeholder — context keeper not built yet)";
}
