/**
 * Engine entrypoint for Track B: `handle(event, raw)` → HookAction.
 *
 * Routing:
 *  - credential red line (needs the RAW tool input) → escalate
 *  - session_start (any source)                     → inject render()
 *  - stop                                           → done-check (+ shadow log)
 *  - prompt_submit                                  → capture the task goal, label shadow records
 *  - pre_tool                                       → shadow-log, allow
 *  - everything else                                → allow
 *
 * Fails open: any error yields { action: "allow" }. Shadow scoring runs in the background so it
 * never delays the hook; call `flushShadow()` to await it (tests, shutdown).
 */
import type { AgentEvent, HookAction } from "../shared/schema.js";
import { openStore, type Store } from "../daemon/store.js";
import { redactSummary } from "../ingest/decisions.js";
import type { LlmClient } from "./llm.js";
import { localLlmFromConfig } from "./localLlm.js";
import { credentialEscalation } from "./gate.js";
import { renderContext } from "./contextKeeper.js";
import { repoFromCwd } from "./repoScope.js";
import { captureGoal, taskIdFor } from "./taskGoal.js";
import { doneCheck } from "./stopCheck.js";
import { labelSession, recordShadow, scoreShadow, shadowId, type ShadowFeatures } from "./shadow.js";
import { selectActiveRules } from "./doneCheck.js";

export interface EngineDeps {
  store: Store;
  /** Enables background P(object) scoring. Omit to log features only. */
  llm?: LlmClient;
  /** Max concurrent background scoring calls (default 4); extra events are logged unscored. */
  maxInFlight?: number;
}

const ALLOW: HookAction = { action: "allow" };
let deps: EngineDeps | undefined;
let defaulted = false;
const inFlight = new Set<Promise<void>>();

export function configureEngine(d: EngineDeps | undefined): void {
  deps = d;
  defaulted = d !== undefined;
}

function getDeps(): EngineDeps | undefined {
  if (deps || defaulted) return deps;
  defaulted = true;
  try {
    let llm: LlmClient | undefined;
    try {
      llm = localLlmFromConfig(); // a model on this machine; env var, else ~/.personify/config, else Ollama defaults
    } catch {
      llm = undefined;
    }
    deps = { store: openStore(), ...(llm ? { llm } : {}) };
  } catch {
    deps = undefined;
  }
  return deps;
}

export async function flushShadow(): Promise<void> {
  await Promise.allSettled([...inFlight]);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The raw (unsanitized) tool input: Claude Code's tool_input, or Cursor-style command/path fields. */
function rawToolInput(raw: unknown): Record<string, unknown> | undefined {
  if (!isObj(raw)) return undefined;
  if (isObj(raw.tool_input)) return raw.tool_input;
  const out: Record<string, unknown> = {};
  for (const k of ["command", "file_path", "path", "url", "input"]) if (raw[k] !== undefined) out[k] = raw[k];
  return Object.keys(out).length ? out : undefined;
}

function features(d: EngineDeps, event: AgentEvent, extra: Partial<ShadowFeatures> = {}): ShadowFeatures {
  return {
    activeRules: selectActiveRules(d.store.listRules({ activeOnly: true }), event.repo, 8).length,
    hasGoal: d.store.getTask(taskIdFor(event.sessionId)) !== undefined,
    ...extra,
  };
}

function shadow(d: EngineDeps, event: AgentEvent, f: ShadowFeatures, agentSummary?: string): void {
  try {
    recordShadow(d.store, event, f);
  } catch {
    return;
  }
  if (!d.llm || f.redLine || inFlight.size >= (d.maxInFlight ?? 4)) return;
  const p: Promise<void> = scoreShadow({ store: d.store, llm: d.llm }, event, f, agentSummary).finally(() => {
    inFlight.delete(p);
  });
  inFlight.add(p);
}

export async function handle(rawEvent: AgentEvent, raw: unknown): Promise<HookAction> {
  try {
    // Repo = git root of the event's cwd (a subdirectory of a repo is that repo).
    const info = repoFromCwd(rawEvent.cwd, rawEvent.repo);
    const event: AgentEvent = info.repo ? { ...rawEvent, repo: info.repo } : rawEvent;
    const d = getDeps();
    // Idempotent (same event id): keeps the activity log complete even if the caller didn't store it.
    if (d && (event.kind === "pre_tool" || event.kind === "file_edit" || event.kind === "prompt_submit")) {
      try {
        d.store.insertEvent(event);
      } catch {
        /* storage must not affect the answer */
      }
    }
    const input = isObj(raw) ? raw : {};

    // 1. Credential red line: needs the raw tool input (the normalized event is sanitized).
    if ((event.kind === "pre_tool" || event.kind === "permission_request") && event.tool) {
      const hit = credentialEscalation({ tool: event.tool.name, input: rawToolInput(raw) });
      if (hit) {
        if (d) shadow(d, event, features(d, event, { redLine: hit.rule }));
        return {
          action: "escalate",
          question: redactSummary(`Agent wants credential/keychain access via ${event.tool.name} (${hit.rule}). Approve?`, 160),
          decisionId: shadowId(event.id),
        };
      }
    }
    if (!d) return ALLOW;

    switch (event.kind) {
      case "session_start": {
        const context = renderContext(d.store, event.sessionId, event.repo, info.root);
        return context ? { action: "inject", context } : ALLOW;
      }
      case "prompt_submit": {
        labelSession(d.store, event.sessionId, input.prompt);
        captureGoal(d.store, event, input.prompt);
        return ALLOW;
      }
      case "stop": {
        const stopHookActive = input.stop_hook_active === true;
        const msg = typeof input.last_assistant_message === "string" ? input.last_assistant_message : undefined;
        // A stop that is the agent asking the user something is not a done claim.
        const isAsk = msg !== undefined && /\?\s*$/.test(msg.trim());
        const action = isAsk ? ALLOW : doneCheck(d.store, event, stopHookActive, info);
        shadow(
          d,
          event,
          features(d, event, { stopHookActive, blocked: action.action === "deny", isAsk }),
          msg === undefined ? undefined : redactSummary(msg, 400),
        );
        return action;
      }
      case "pre_tool":
        shadow(d, event, features(d, event));
        return ALLOW;
      default:
        return ALLOW;
    }
  } catch {
    return ALLOW;
  }
}
