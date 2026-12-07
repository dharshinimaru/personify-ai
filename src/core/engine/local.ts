import type { DecisionEngine, EngineInput, EngineOutput } from "../../shared/decision.js";
import { checkRefusal } from "./refusal.js";
import { toRawScores, validateQuestions } from "./schema.js";
import { buildWhy, chosenLabel } from "./why.js";

/**
 * Wire protocol between LocalEngine and a scoring server running on the user's own machine
 * (the AIC Qwen + role-adapter server). Proposal: docs/proposals/aic-local-engine.md.
 *
 * Request (POST {url}/v1/score): the same data the frontier engine puts in its prompt, nothing more.
 * Response: option weights in the frontier engine's output shape, so one validator covers both engines.
 */
export const LOCAL_ENGINE_PROTOCOL = "aic.engine/v1";

export interface LocalScoreRequest {
  protocol: typeof LOCAL_ENGINE_PROTOCOL;
  domain: EngineInput["domain"];
  state: EngineInput["state"];
  context?: string;
  questions: EngineInput["questions"];
  /** Verified preferences only, indexed like the frontier engine's <verified_preferences>. */
  verified_preferences: { i: number; text: string }[];
}

export interface LocalScoreResponse {
  /** choice/score: weight per declared option or integer score; noul: { yes: P(yes) }. Renormalized here. */
  answers: unknown;
  /** Indices into verified_preferences that informed the answers (feeds the templated `why`). */
  supporting?: unknown;
  /** Server-side model + adapter id, e.g. "qwen3.5-4b+safety-v7-noisy". */
  engine_version?: unknown;
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface LocalEngineOptions {
  /** Base URL of the local scoring server, e.g. http://127.0.0.1:8770. */
  url: string;
  timeoutMs?: number;
  fetch?: FetchLike;
  /**
   * The engine sees raw state and context, so by default it may only talk to a loopback address:
   * the point of a local engine is that this data never leaves the user's machine.
   */
  allowRemote?: boolean;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function isLoopbackUrl(url: string): boolean {
  try {
    return LOOPBACK.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Stage 1 engine: an open-weight model with adapters, served on the user's machine.
 * Same contract as FrontierEngine (typed answers only, `why` templated from our own data, refusals
 * checked before any call). Not wired into the API factory yet. Any error throws, so callers keep
 * their existing fail-open handling.
 */
export class LocalEngine implements DecisionEngine {
  readonly version: string;
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(opts: LocalEngineOptions) {
    if (!opts.allowRemote && !isLoopbackUrl(opts.url)) {
      throw new Error("LocalEngine url must be a loopback address (set allowRemote to override)");
    }
    this.url = opts.url.replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? 5000;
    this.fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.version = "local-v1";
  }

  async score(input: EngineInput): Promise<EngineOutput> {
    validateQuestions(input.questions);
    checkRefusal(input);

    const verified = (input.userState?.preferences ?? []).filter((p) => p.verified).map((p) => p.text);
    const body: LocalScoreRequest = {
      protocol: LOCAL_ENGINE_PROTOCOL,
      domain: input.domain,
      state: input.state,
      ...(input.context !== undefined ? { context: input.context } : {}),
      questions: input.questions,
      verified_preferences: verified.map((text, i) => ({ i, text })),
    };

    const res = await this.fetchImpl(`${this.url}/v1/score`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`local engine returned HTTP ${res.status}`);

    let parsed: LocalScoreResponse;
    try {
      parsed = (await res.json()) as LocalScoreResponse;
    } catch {
      throw new Error("local engine returned invalid JSON");
    }
    if (!parsed || typeof parsed !== "object") throw new Error("local engine returned invalid JSON");
    const raw = toRawScores(input.questions, parsed.answers);

    // Server text is never shown to callers: `why` comes from our own verified preferences and the chosen label.
    const idx = Array.isArray(parsed.supporting) ? parsed.supporting : [];
    const supporting = [...new Set(idx.filter((i): i is number => Number.isInteger(i) && i >= 0 && i < verified.length))]
      .slice(0, 3)
      .map((i) => verified[i]!);

    const served = typeof parsed.engine_version === "string" && /^[\w.+:-]{1,80}$/.test(parsed.engine_version)
      ? parsed.engine_version
      : "unknown";

    return {
      raw,
      why: buildWhy(input.domain, supporting, chosenLabel(input.questions, raw)),
      engine_version: `${this.version}:${served}`,
      cost_usd: 0,
    };
  }
}
