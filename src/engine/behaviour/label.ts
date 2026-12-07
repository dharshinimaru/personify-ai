/**
 * Label open guesses from what the user did next. Only the label is stored, never their message.
 *
 *  done       they object to the work -> blocking would have been right
 *  objection  they object -> the change they name (or the last one) was the one; the rest are unknown
 *  question   their actual choice, compared with the predicted one
 * For things Personify did: reversing it marks it undone (and pauses it), else accepted.
 */
import type { BehaviourRecord } from "../../shared/schema.js";
import type { Store } from "../../daemon/store.js";
import { matchOption, YES } from "../../ingest/decisions.js";
import { classifyReply, parseAskAnswers } from "../../daemon/dogfoodReplies.js";
import { isUndo, objectsToWork, typedText } from "../feedback.js";
import { settle } from "./ledger.js";
import { similarLabel } from "./question.js";

const open = (store: Store, sessionId: string): BehaviourRecord[] => store.listBehaviour({ sessionId }).filter((r) => r.outcome === "pending");

/** The user's choice from a free-text reply to a plain-text question, or undefined when it says nothing. */
export function replyChoice(prompt: string, options: string[]): string | undefined {
  const t = typedText(prompt);
  if (!t) return undefined;
  if (options.length === 2 && options[0] === "yes") {
    const r = classifyReply(t);
    return r === "affirm" && t.length <= 200 ? "yes" : r === "negate" ? "no" : undefined;
  }
  return t.length <= 200 ? (matchOption(t, options) ?? (YES.test(t) && t.split(/\s+/).length <= 4 ? options[0] : undefined)) : undefined;
}

function resolveInbox(store: Store, r: BehaviourRecord): void {
  if (r.behaviour === "question") store.resolveInbox(r.id, "answered");
}

/** The user's next message. Returns the behaviours paused because Personify's action was reversed. */
export function labelOnPrompt(store: Store, sessionId: string, prompt: unknown, rewritten: string[] = []): string[] {
  const records = open(store, sessionId);
  const paused: string[] = [];
  const done = (id: string, outcome: BehaviourRecord["outcome"], answer?: string): void => {
    const p = settle(store, id, outcome, answer);
    if (p) paused.push(p);
  };
  const text = typedText(prompt);
  // A change to a file the user then rewrote themselves was one they didn't want as written.
  const wasRewritten = (r: BehaviourRecord): boolean => !!r.what && rewritten.includes(r.what.slice(r.what.indexOf(": ") + 2));
  const raw = typeof prompt === "string" ? prompt : "";
  if (!raw.trim()) {
    for (const r of records) done(r.id, "noise");
    return paused;
  }
  const objected = objectsToWork(raw);
  const shadowActions: BehaviourRecord[] = [];
  for (const r of records) {
    resolveInbox(store, r);
    if (r.auto) done(r.id, isUndo(raw) ? "undone" : "accepted");
    else if (r.behaviour === "done") done(r.id, objected ? "accepted" : "rejected");
    else if (r.behaviour === "objection" && wasRewritten(r)) done(r.id, "accepted");
    else if (r.behaviour === "objection") shadowActions.push(r);
    else {
      const choice = r.options ? replyChoice(text, r.options) : undefined;
      if (choice === undefined || r.choice === undefined) done(r.id, "noise", choice);
      else done(r.id, choice === r.choice ? "accepted" : "rejected", choice);
    }
  }
  if (!objected) for (const r of shadowActions) done(r.id, "rejected");
  else {
    const named = shadowActions.filter((r) => {
      const file = r.what?.split(/[/\s:]+/).pop();
      return !!file && file.includes(".") && text.includes(file);
    });
    const blamed = new Set((named.length ? named : shadowActions.slice(-1)).map((r) => r.id));
    for (const r of shadowActions) done(r.id, blamed.has(r.id) ? "accepted" : "noise");
  }
  return paused;
}

/** An AskUserQuestion the user answered in the dialog. */
export function labelAskAnswer(store: Store, sessionId: string, response: unknown): void {
  const answers = parseAskAnswers(response);
  if (answers.length === 0) return;
  const records = open(store, sessionId).filter((r) => r.behaviour === "question" && !r.auto && r.options && r.question);
  for (const r of records) {
    const hit = answers.find((a) => similarLabel(a.q, r.question!)) ?? (records.length === 1 && answers.length === 1 ? answers[0] : undefined);
    if (!hit) continue;
    resolveInbox(store, r);
    const option = r.options!.find((o) => o.toLowerCase() === hit.a.toLowerCase());
    // Their own words instead of an option: the prediction was wrong.
    settle(store, r.id, r.choice === undefined ? "noise" : option === r.choice ? "accepted" : "rejected", option);
  }
}
