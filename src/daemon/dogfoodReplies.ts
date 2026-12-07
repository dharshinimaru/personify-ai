/**
 * Local-only classification of the user's next message / AskUserQuestion answer.
 * Text never leaves the machine and is never stored: only the resulting label is reported.
 */
import { redactLabel } from "./dogfoodFeatures.js";

const AFFIRM = /^\s*(y|yes|yep|yeah|yup|ok|okay|sure|go ahead|go for it|do it|proceed|continue|sounds good|looks good|lgtm|perfect|great|thanks|thank you|please do|that works|approved?)\b/i;
const NEGATE = /^\s*(n|no|nope|nah|don'?t|do not|stop|wait|hold on|cancel|never ?mind|not (now|yet|that))\b/i;
const OBJECT = /\b(wrong|broken|doesn'?t work|does not work|didn'?t work|not working|still (fail|broken|wrong|not)|fails?|failing|revert|undo|roll ?back|that'?s not|isn'?t (right|working|done)|not what i|why did you|you (forgot|missed|broke)|incomplete|missing|bug|error)\b/i;

export type Reply = "affirm" | "negate" | "other";

export function classifyReply(text: unknown): Reply {
  if (typeof text !== "string") return "other";
  const t = text.trim();
  if (!t) return "other";
  if (NEGATE.test(t)) return "negate";
  if (AFFIRM.test(t)) return "affirm";
  return "other";
}

/** True when the message objects to the result of the work just claimed done. */
export function objectsToResult(text: unknown): boolean {
  if (typeof text !== "string") return false;
  return classifyReply(text) === "negate" || OBJECT.test(text);
}

/**
 * Extract `question -> answer` pairs from an AskUserQuestion tool_response.
 * Accepts `{ answers: {q: a} }`, or text like `"Q"="A", "Q2"="A2"`. Values are redacted like option labels.
 */
export function parseAskAnswers(response: unknown): { q: string; a: string }[] {
  const out: { q: string; a: string }[] = [];
  const add = (q: unknown, a: unknown): void => {
    if (typeof q === "string" && typeof a === "string" && a.trim()) out.push({ q: redactLabel(q), a: redactLabel(a) });
  };
  if (response && typeof response === "object" && !Array.isArray(response)) {
    const answers = (response as Record<string, unknown>).answers;
    if (answers && typeof answers === "object" && !Array.isArray(answers)) {
      for (const [q, a] of Object.entries(answers)) add(q, a);
      if (out.length > 0) return out;
    }
  }
  let text = "";
  if (typeof response === "string") text = response;
  else if (response && typeof response === "object") {
    const r = response as Record<string, unknown>;
    for (const k of ["content", "text", "result", "output"]) if (typeof r[k] === "string") text += `${r[k]}\n`;
    if (!text) {
      try {
        text = JSON.stringify(response).slice(0, 20000);
      } catch {
        text = "";
      }
    }
  }
  const re = /"((?:[^"\\]|\\.)*)"\s*=\s*"((?:[^"\\]|\\.)*)"/g;
  for (let m = re.exec(text); m; m = re.exec(text)) add(m[1]!.replace(/\\"/g, '"'), m[2]!.replace(/\\"/g, '"'));
  return out;
}
