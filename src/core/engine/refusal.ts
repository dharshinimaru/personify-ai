import type { EngineInput } from "../../shared/decision.js";

/** Thrown before any model call when a question is out of bounds. The API maps it to HTTP 422. */
export class EngineRefusalError extends Error {
  constructor(readonly reason: "protected_attribute" | "third_party_credit_hiring_housing", message: string) {
    super(message);
    this.name = "EngineRefusalError";
  }
}

const REGULATED_DOMAIN = /\b(credit|lending|loans?|mortgage|hiring|recruit\w*|employment|housing|tenan\w+|rental|underwrit\w*)\b/i;
const THIRD_PARTY = /\b(applicants?|candidates?|tenants?|borrowers?|job[- ]?seekers?|prospective|employees?|resume|cv|screening|third[- ]party|this person|that person)\b/i;
const PROTECTED =
  /\b(race|racial|ethnic\w*|religio\w*|sexual orientation|gay|lesbian|transgender|gender identity|disabilit\w+|disabled|pregnan\w+|national origin|nationality|citizenship status|immigration status|political (affiliation|party|views)|medical condition|health condition|genetic|marital status|caste)\b/i;

/** Text the check looks at: domain, question names and instructions, and state keys/values (shallow). */
function haystack(input: EngineInput): { questions: string; all: string } {
  const q = Object.entries(input.questions)
    .map(([name, qu]) => `${name} ${qu.instructions} ${qu.type === "choice" ? qu.options.join(" ") : ""}`)
    .join("\n");
  const state = Object.entries(input.state).map(([k, v]) => `${k} ${typeof v === "string" ? v : ""}`).join("\n");
  return { questions: q, all: `${input.domain}\n${q}\n${state}` };
}

/** Conservative, deterministic guard. Over-refusing is preferred to predicting on protected attributes. */
export function checkRefusal(input: EngineInput): void {
  const { questions, all } = haystack(input);
  if (PROTECTED.test(questions)) {
    throw new EngineRefusalError("protected_attribute", "Questions about protected attributes are not supported.");
  }
  if (REGULATED_DOMAIN.test(input.domain) && THIRD_PARTY.test(all)) {
    throw new EngineRefusalError(
      "third_party_credit_hiring_housing",
      "Credit, hiring and housing decisions about third parties are not supported.",
    );
  }
}
