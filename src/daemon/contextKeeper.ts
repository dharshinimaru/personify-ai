/**
 * Context keeper seam (Track B). Builds the text re-injected after compaction (Cursor, which has no
 * compact -> SessionStart path): the task goal and the user's rules, from the same renderer Claude Code's
 * SessionStart uses.
 *
 * Privacy: output never contains raw prompt text or code.
 */
import { renderContext } from "../engine/contextKeeper.js";
import type { Store } from "./store.js";

export function buildReinjectContext(sessionId: string, store: Store, repo?: string): string {
  try {
    const text = renderContext(store, sessionId, repo);
    if (text) return `personify: context was compacted. ${text}`;
  } catch {
    /* fall through */
  }
  return "personify: context was compacted. Re-anchor on the task goal and the user's active rules.";
}
