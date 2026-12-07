import { handleEvent } from "../../src/daemon/server.js";
import { openStore, type Store } from "../../src/daemon/store.js";
import { configureEngine, flushShadow, handle, type EngineDeps } from "../../src/engine/index.js";
import type { LlmClient } from "../../src/engine/llm.js";
import type { ScoringEngine } from "../../src/daemon/localScoring.js";
import type { BehaviourRecord, RedLine } from "../../src/shared/schema.js";

/** A model that objects with probability `p`, citing `ruleIds`. */
export const objector = (p: number, ruleIds: string[] = []): LlmClient => ({ complete: async () => JSON.stringify({ p_object: p, ruleIds, rationale: "r", objection: "o" }) });
export const broken: LlmClient = { complete: async () => Promise.reject(new Error("model down")) };
export const hanging: LlmClient = { complete: () => new Promise<string>(() => undefined) };

/** A model that puts `weight` on the option at `index`. */
export const chooser = (index = 0, weight = 0.99): ScoringEngine => ({
  version: "test",
  score: async (input) => {
    const q = input.questions.pick!;
    if (q.type !== "choice") throw new Error("choice expected");
    const rest = (1 - weight) / (q.options.length - 1);
    return { pick: { type: "choice", distribution: Object.fromEntries(q.options.map((o, i) => [o, i === index ? weight : rest])) } };
  },
});

export interface Rig {
  store: Store;
  /** Run one native event through the real server path; returns the parsed hook output. */
  send(nativeEvent: string, payload?: Record<string, unknown>, agent?: "claude_code" | "cursor"): Promise<Record<string, any> | null>;
  records(): BehaviourRecord[];
  on(name: string, repo?: string): void;
}

export function rig(deps: Partial<EngineDeps> = {}, redLines: RedLine[] = []): Rig {
  const store = deps.store ?? openStore(":memory:");
  store.saveSettings({ userId: "local", confidenceThreshold: 0.9, preferAskOverGuess: true, redLines, escalation: { desktop: false }, shareAnonymousDecisions: false, includedRepos: [] });
  configureEngine({ name: "Sam", deadlineMs: 200, ...deps, store });
  return {
    store,
    async send(nativeEvent, payload = {}, agent = "claude_code") {
      const out = await handleEvent(
        { agent, nativeEvent, payload: { session_id: "s1", cwd: "/work/app", permission_mode: "default", ...payload } },
        store,
        { engine: handle, optOutDir: "/nonexistent" },
      );
      await flushShadowSoon();
      return out.stdout ? (JSON.parse(out.stdout) as Record<string, any>) : null;
    },
    records: () => store.listBehaviour(),
    on: (name, repo = "") => store.setBehaviourMode(name, repo, "auto"),
  };
}

/** Let background scoring finish, without waiting on a model that never answers. */
async function flushShadowSoon(): Promise<void> {
  await Promise.race([flushShadow(), new Promise((r) => setTimeout(r, 250))]);
}

export const ran = { tool_name: "Bash", tool_input: { command: "npm run build" } };
export const stop = (message: string, extra: Record<string, unknown> = {}) => ({ last_assistant_message: message, stop_hook_active: false, ...extra });
