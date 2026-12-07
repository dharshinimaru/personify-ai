/** The first time it answers a prompt for you, one notification says what and why. Once, ever. */
import { describeUse } from "../ingest/decisions.js";
import type { AgentEvent } from "../shared/schema.js";
import { keyOfDescription, priorFromDecisions, priorFromLog } from "./actionPrior.js";
import { readRecords } from "./autoAnswer.js";
import { cleanQuestion, type Notifier } from "./escalate.js";
import type { Store } from "./store.js";

export const FIRST_ANSWER_KEY = "first_answer_notified";

export function firstAnswerNotice(what: string, approved: number, n: number): string {
  const command = what.replace(/^Bash: /, "").replace(": ", " ");
  const why = n > 0 ? ` (you approved this ${approved} of ${n} times)` : "";
  return cleanQuestion(`Personify answered ${command} for you${why}. Undo with personify auto off.`);
}

/** Best-effort and detached: never delays the answer and never throws. */
export function notifyFirstAnswer(store: Store, dir: string | null, event: AgentEvent, notifier: Notifier, log?: (m: string) => void): void {
  try {
    if (!event.tool || store.getKv(FIRST_ANSWER_KEY) || store.getSettings("local")?.escalation.desktop === false) return;
    store.setKv(FIRST_ANSWER_KEY, new Date().toISOString());
    const what = describeUse({ id: event.id, name: event.tool.name, input: event.tool.input });
    const history = priorFromLog(dir ? readRecords(dir) : [], priorFromDecisions(store.listDecisions())).stats(keyOfDescription(what));
    void notifier.desktop("personify", firstAnswerNotice(what, history.approved, history.n)).catch(() => undefined);
  } catch {
    log?.("auto: first-answer notification failed");
  }
}
