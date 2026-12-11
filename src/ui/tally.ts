/** What happened in one session, counted once for the status line, the session lines and the audit. */
import type { Store } from "../daemon/store.js";
import { callsOf } from "../v3/log.js";
import type { V3Record } from "../v3/record.js";
import { loadSession } from "../v3/session.js";
import { actOf, agreed, isCall } from "./actions.js";

export interface Tally {
  /** Everything looked at, including reads that needed no call. */
  checked: number;
  held: number;
  steered: number;
  sent: number;
  asked: number;
  answered: number;
  /** Only noted, because the kind is still Learning. */
  wouldSteer: number;
  wouldSend: number;
  wouldAsk: number;
  /** Would-steers you then did what it would have said / did not. */
  wouldSteerAgreed: number;
  /** Steps where its call and yours were the same. */
  agreed: number;
}

export const sessionCalls = (store: Pick<Store, "listV3">, sessionId: string): V3Record[] => callsOf(store, sessionId).filter(isCall);

export function tallyOf(calls: V3Record[], routine = 0): Tally {
  const t: Tally = { checked: calls.length + routine, held: 0, steered: 0, sent: 0, asked: 0, answered: 0, wouldSteer: 0, wouldSend: 0, wouldAsk: 0, wouldSteerAgreed: 0, agreed: 0 };
  let apart = 0;
  for (const r of calls) {
    const d = actOf(r);
    const same = agreed(r);
    if (d.act === "held") t.held++;
    else if (d.act === "answered for you") t.answered++;
    else if (d.act === "steered") {
      if (d.would) {
        t.wouldSteer++;
        if (same) t.wouldSteerAgreed++;
      } else t.steered++;
    } else if (d.act === "sent back") {
      if (d.would) t.wouldSend++;
      else t.sent++;
    } else if (d.act === "asked you") {
      if (d.would) t.wouldAsk++;
      else t.asked++;
    }
    // Apart: held; stepped in (or would have) without you bearing it out; let through something you didn't.
    if (d.act === "held") apart++;
    else if (d.act === "steered" || d.act === "sent back" || d.act === "asked you") apart += same === true ? 0 : 1;
    else apart += same === false ? 1 : 0;
  }
  t.agreed = Math.max(0, t.checked - apart);
  return t;
}

export const sessionTally = (store: Pick<Store, "listV3" | "getKv">, sessionId: string): Tally =>
  tallyOf(sessionCalls(store, sessionId), loadSession(store as Store, sessionId).routine);
