import type { Question, RawScore } from "../../shared/decision.js";

export const MAX_SCORE_VALUES = 21;

export function validateQuestions(questions: Record<string, Question>): void {
  for (const [name, q] of Object.entries(questions)) {
    if (q.type === "choice") {
      const n = q.options.length;
      if (n < 2 || n > 32 || new Set(q.options).size !== n) throw new Error(`question ${name}: need 2..32 unique options`);
    } else if (q.type === "score") {
      if (!Number.isInteger(q.min) || !Number.isInteger(q.max) || q.max <= q.min || q.max - q.min + 1 > MAX_SCORE_VALUES) {
        throw new Error(`question ${name}: score needs integer min < max with at most ${MAX_SCORE_VALUES} values`);
      }
    } else if (q.type !== "noul") {
      throw new Error(`question ${name}: unknown type`);
    }
  }
}

export const scoreKeys = (min: number, max: number): string[] =>
  Array.from({ length: max - min + 1 }, (_, i) => String(min + i));

const num = { type: "number" } as const;
const objOf = (keys: string[]) => ({
  type: "object",
  properties: Object.fromEntries(keys.map((k) => [k, num])),
  required: keys,
  additionalProperties: false,
});

/**
 * JSON schema for structured output: one entry per question, keyed over the DECLARED options only,
 * plus the indices of the verified preferences that informed the answers. There is no free-text field:
 * the model never writes the `why` (it is templated from our own data).
 */
export function buildOutputSchema(questions: Record<string, Question>, verifiedCount = 0): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (const [name, q] of Object.entries(questions)) {
    if (q.type === "choice") props[name] = objOf(q.options);
    else if (q.type === "score") props[name] = objOf(scoreKeys(q.min, q.max));
    else props[name] = objOf(["yes"]);
  }
  const properties: Record<string, unknown> = {
    answers: { type: "object", properties: props, required: Object.keys(props), additionalProperties: false },
  };
  if (verifiedCount > 0) {
    properties.supporting = {
      type: "array",
      items: { type: "integer", enum: Array.from({ length: verifiedCount }, (_, i) => i) },
      maxItems: 3,
    };
  }
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}

/** Output budget sized to the declared questions (JSON entries are cheap; truncation would be an error). */
export function maxTokensFor(questions: Record<string, Question>): number {
  let entries = 0;
  for (const q of Object.values(questions)) entries += q.type === "choice" ? q.options.length : q.type === "score" ? q.max - q.min + 1 : 1;
  return Math.min(4000, 120 + 24 * entries + 24 * Object.keys(questions).length);
}

function normalize(keys: string[], dist: unknown): Record<string, number> {
  const d = (dist && typeof dist === "object" ? dist : {}) as Record<string, unknown>;
  const vals = keys.map((k) => {
    const v = d[k];
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
  });
  const sum = vals.reduce((a, b) => a + b, 0);
  return Object.fromEntries(keys.map((k, i) => [k, sum > 0 ? vals[i]! / sum : 1 / keys.length]));
}

/** Validates model output against the declared questions; ignores undeclared keys; renormalizes. */
export function toRawScores(questions: Record<string, Question>, answers: unknown): Record<string, RawScore> {
  const a = (answers && typeof answers === "object" ? answers : {}) as Record<string, unknown>;
  const out: Record<string, RawScore> = {};
  for (const [name, q] of Object.entries(questions)) {
    const v = a[name] as Record<string, unknown> | undefined;
    if (v === undefined || typeof v !== "object" || v === null) throw new Error(`model output missing answer for ${name}`);
    if (q.type === "choice") out[name] = { type: "choice", distribution: normalize(q.options, v) };
    else if (q.type === "score") out[name] = { type: "score", distribution: normalize(scoreKeys(q.min, q.max), v) };
    else {
      const p = v.yes;
      if (typeof p !== "number" || !Number.isFinite(p)) throw new Error(`model output invalid for ${name}`);
      out[name] = { type: "noul", p: Math.min(1, Math.max(0, p)) };
    }
  }
  return out;
}
