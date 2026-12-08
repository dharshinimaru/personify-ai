/**
 * What the user's next message says about the turn before it. Pure; the text is read in memory and
 * only the resulting class is ever stored.
 *
 *  - objectsToWork: the message pushes back on what the agent did or claimed.
 *  - metaFeedback: the message is about how much the agent should have asked.
 *  - isUndo: the message reverses something Personify did for the user.
 */
import type { MetaFeedback } from "../shared/schema.js";
import { CORRECTION_START } from "../ingest/decisions.js";

const PASTE_BLOCK = /<\\?pasted_content\b[^>]*>[\s\S]*?(?:<\\?\/pasted_content\b[^>]*>|$)/gi;
const SYSTEM_BLOCK = /<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/gi;
/** Longer messages are task briefs that quote all sorts of phrases. */
const MAX_FEEDBACK_LEN = 1000;

/** The user's own typed words: pasted blocks, injected reminders and code removed. */
export function typedText(text: unknown): string {
  if (typeof text !== "string") return "";
  return text.replace(SYSTEM_BLOCK, " ").replace(PASTE_BLOCK, " ").replace(/```[\s\S]*?(```|$)/g, " ").trim();
}

export const INTERRUPTED_MARK = /^\s*\[Request interrupted by user/i;

const NEGATE_START = /^\s*(no|nope|nah|don'?t|do not|stop|wait|hold on|cancel|not (now|yet|that))\b/i;
const OBJECT =
  /\b(wrong|broken|doesn'?t work|does not work|didn'?t work|did not work|not working|still (fail\w*|broken|wrong|not|doesn'?t|isn'?t)|revert|undo|roll ?back|that'?s not|that is not|isn'?t (right|working|done|fixed)|is not (right|working|done|fixed)|not what i|why did you|why didn'?t you|you (forgot|missed|broke|didn'?t|haven'?t)|incomplete|not done|not fixed)\b/i;
const MAX_OBJECTION_LEN = 600;
/**
 * Anywhere in the opening of a short message. A "don't" further in is not here on purpose: it limits the
 * next task ("open the PR. Don't merge."), it doesn't object to the last one.
 */
const REVERSES = /\b(instead|revert|undo|rather than|let'?s not|lets not|don'?t do that)\b/i;
const SHORT = 400;

/** A review that sends the work back, often pasted in whole. Only the opening is read: that says what a message is. */
const REWORK: RegExp[] = [
  /\b(review of|i reviewed|(pr|code)( ?#?\d+)? review)\b[\s\S]{0,200}?\b(fix(es)?|changes?|update)\b/i,
  /\b(one|two|three|four|five|a few|a couple of|\d+) (fix(es)?|changes?)(:|[^.\n]{0,30}?\b(before (we )?merg\w*|then (merge|run)))/i,
  /\b(breaks|doesn'?t (match|follow)|does not (match|follow)|contradicts|violates) (the )?(spec|design|plan)\b/i,
  /\bfind out why\b[^.\n]{0,80}?\b(doesn'?t|does not|isn'?t|didn'?t|wrong|fail\w*)\b/i,
];
const OPENING = 600;

export function asksForRework(text: unknown): boolean {
  if (typeof text !== "string") return false;
  const opening = text.replace(SYSTEM_BLOCK, " ").replace(/<\\?\/?pasted_content\b[^>]*>/gi, " ").replace(/```[\s\S]*?(```|$)/g, " ").trim().slice(0, OPENING);
  return REWORK.some((re) => re.test(opening));
}

export function objectsToWork(text: unknown): boolean {
  if (asksForRework(text)) return true;
  const t = typedText(text);
  if (!t) return false;
  if (INTERRUPTED_MARK.test(t)) return true;
  if (t.length > MAX_OBJECTION_LEN) return false;
  const corrects = t.length <= SHORT && (CORRECTION_START.test(t) || REVERSES.test(t));
  return corrects || NEGATE_START.test(t) || OBJECT.test(t);
}

/** Listed in `personify audit` so the counts can be checked. Checked in this order. */
export const META_PATTERNS: Array<[MetaFeedback, string, RegExp]> = [
  ["less_autonomy", "why didn't you ask", /\bwhy (didn'?t|did you not) (you )?ask\b/i],
  ["less_autonomy", "you should have asked", /\byou should(?:'ve| have) (asked|checked)\b/i],
  ["less_autonomy", "ask me first / before", /\bask me (first|before)\b/i],
  ["less_autonomy", "don't ... without asking", /\b(don'?t|do not|never)\b[^.?!\n]{0,60}\bwithout (asking|checking)\b/i],
  ["more_autonomy", "just do it", /\bjust (do it|go ahead|proceed|fix it|make the change)\b/i],
  ["more_autonomy", "don't ask me", /\b(don'?t|do not|stop) ask(ing)?( me)?\b/i],
  ["more_autonomy", "no need to ask", /\b(no need to ask|you don'?t (need|have) to ask|without asking me)\b/i],
];

export function metaFeedback(text: unknown): { kind: MetaFeedback; pattern: string } | undefined {
  const t = typedText(text);
  if (!t || t.length > MAX_FEEDBACK_LEN) return undefined;
  for (const [kind, pattern, re] of META_PATTERNS) if (re.test(t)) return { kind, pattern };
  return undefined;
}

const UNDO = /\b(revert|undo|roll ?back|why did you|shouldn'?t have|should not have|i didn'?t (want|ask)|not what i)\b/i;

export function isUndo(text: unknown): boolean {
  const t = typedText(text);
  if (!t) return false;
  if (INTERRUPTED_MARK.test(t)) return true;
  if (metaFeedback(t)?.kind === "less_autonomy") return true;
  return t.length <= MAX_OBJECTION_LEN && (UNDO.test(t) || NEGATE_START.test(t));
}
