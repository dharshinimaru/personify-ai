/**
 * Engine adapter (Track B). The daemon talks to the engine only through
 * `handle(event, raw): Promise<HookAction>` (Track A: src/engine/index.ts).
 *
 * Until Track A exports `handle`, a local stub returning `allow` is used.
 * Everything here fails open: errors and timeouts resolve to `allow`.
 */
import { DECISION_EVENTS } from "../shared/api.js";
import type { AgentEvent, HookAction } from "../shared/schema.js";
import type { Store } from "./store.js";

export type EngineHandle = (event: AgentEvent, raw: unknown) => Promise<HookAction>;

export const ALLOW: HookAction = { action: "allow" };

/** Decision events may wait for a prediction; observe events must be near-instant. */
export const DECISION_ENGINE_TIMEOUT_MS = 4000;
export const OBSERVE_ENGINE_TIMEOUT_MS = 300;

export interface EngineTimeouts {
  decisionMs: number;
  observeMs: number;
}

export const DEFAULT_TIMEOUTS: EngineTimeouts = {
  decisionMs: DECISION_ENGINE_TIMEOUT_MS,
  observeMs: OBSERVE_ENGINE_TIMEOUT_MS,
};

/** Local stand-in with the exact signature of the real engine. */
export const stubHandle: EngineHandle = async () => ALLOW;

/**
 * Uses the real engine's `handle` if it exists, else the stub. Never rejects.
 * If the engine exports `configureEngine`, it is given the daemon's store so both share one connection.
 */
export async function loadEngine(store?: Store): Promise<EngineHandle> {
  try {
    const mod = (await import("../engine/index.js")) as Record<string, unknown>;
    if (typeof mod.handle === "function") {
      if (store && typeof mod.configureEngine === "function") {
        try {
          // The model on this machine (loopback only). Without it nothing is scored and nothing acts.
          const local = (await import("../engine/localLlm.js")).localLlmFromConfig();
          (mod.configureEngine as (d: { store: Store; llm?: unknown }) => void)({ store, ...(local ? { llm: local } : {}) });
        } catch {
          // engine keeps its own default deps
        }
        // Build the decision model now, so the first hook of the day doesn't pay for it.
        try {
          (await import("../v3/consult.js")).modelFor(store);
        } catch {
          // built on first use instead
        }
      }
      return mod.handle as EngineHandle;
    }
  } catch {
    // engine failed to load: fall through to the stub
  }
  return stubHandle;
}

const VALID_ACTIONS = new Set(["allow", "deny", "inject", "answer", "escalate", "inform"]);

function isHookAction(v: unknown): v is HookAction {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as { action?: unknown }).action === "string" &&
    VALID_ACTIONS.has((v as { action: string }).action)
  );
}

export function timeoutFor(nativeEvent: string, t: EngineTimeouts = DEFAULT_TIMEOUTS): number {
  return DECISION_EVENTS.has(nativeEvent) ? t.decisionMs : t.observeMs;
}

/**
 * Run the engine with a deadline. Slow, throwing, or malformed engines yield `allow`.
 * `engine` may be a promise (still loading); loading counts against the deadline.
 */
export async function runEngine(
  engine: EngineHandle | Promise<EngineHandle>,
  event: AgentEvent,
  raw: unknown,
  nativeEvent: string,
  timeouts: EngineTimeouts = DEFAULT_TIMEOUTS,
  onFailure?: (reason: "timeout" | "error" | "invalid") => void,
): Promise<HookAction> {
  const ms = timeoutFor(nativeEvent, timeouts);
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  try {
    const work = (async () => (await engine)(event, raw))();
    work.catch(() => undefined); // a late rejection after the deadline must not be unhandled
    const result = await Promise.race([work, deadline]);
    if (result === "timeout") {
      onFailure?.("timeout");
      return ALLOW;
    }
    if (!isHookAction(result)) {
      onFailure?.("invalid");
      return ALLOW;
    }
    return result;
  } catch {
    onFailure?.("error");
    return ALLOW;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
