/**
 * The LlmClient for the individual version: a model running on the user's own machine.
 *
 * Talks to any OpenAI-compatible server on loopback (Ollama, LM Studio, llama.cpp `llama serve`).
 * Nothing is sent off the machine: a non-loopback URL is refused, so a typo or a hostile config
 * can't turn rule learning into an upload.
 *
 * Settings, in order: PERSONIFY_LLM_URL / PERSONIFY_LLM_MODEL in the environment, then the same keys
 * in <.personify dir>/config (mode 0600, shared with the other personify settings), then defaults.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { configPath, parseConfig } from "./configFile.js";
import { isLoopbackUrl } from "../core/engine/local.js";
import type { LlmClient } from "./llm.js";

export const URL_VAR = "PERSONIFY_LLM_URL";
export const MODEL_VAR = "PERSONIFY_LLM_MODEL";
/** Optional: what agents are told to call you ("answering as <name>"). Unset = "the user". */
export const USER_NAME_VAR = "PERSONIFY_USER_NAME";
/** Ollama's default address. LM Studio (1234) and llama.cpp (8080) work too: set PERSONIFY_LLM_URL. */
export const DEFAULT_LOCAL_URL = "http://127.0.0.1:11434";
/** Qwen3.5 4B: about 3.4 GB in Ollama, runs on most recent laptops. */
export const DEFAULT_LOCAL_MODEL = "qwen3.5:4b";
/** Families tried, in order, when the default model isn't installed. */
const PREFERRED_FAMILIES = ["qwen3.5", "qwen3", "gemma3", "llama3", "mistral"];
const CALL_TIMEOUT_MS = 180_000;
const PROBE_TIMEOUT_MS = 2_000;

export interface LocalLlmConfig {
  url: string;
  model: string;
}

export type LocalSource = "env" | "config" | "default";

interface Opts {
  /** The .personify directory (default: $PERSONIFY_HOME or ~/.personify). */
  dir?: string;
  env?: NodeJS.ProcessEnv;
}

type FetchLike = (
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const defaultFetch = (): FetchLike => globalThis.fetch as unknown as FetchLike;

function readConfig(dir?: string): Record<string, string> {
  try {
    const path = configPath(dir);
    const st = statSync(path);
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) return {}; // too open: ignored, as for the key
    return parseConfig(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

/** The local model settings to use. Never throws. */
export function resolveLocalLlmConfig(opts: Opts = {}): LocalLlmConfig & { source: LocalSource } {
  const env = opts.env ?? process.env;
  const file = readConfig(opts.dir);
  const envUrl = env[URL_VAR]?.trim();
  const envModel = env[MODEL_VAR]?.trim();
  const url = envUrl || file[URL_VAR]?.trim() || DEFAULT_LOCAL_URL;
  const model = envModel || file[MODEL_VAR]?.trim() || DEFAULT_LOCAL_MODEL;
  const source: LocalSource = envUrl || envModel ? "env" : file[URL_VAR] || file[MODEL_VAR] ? "config" : "default";
  return { url: url.replace(/\/+$/, ""), model, source };
}

/** Saves the URL and model to <.personify dir>/config (0600), keeping every other line. */
export function saveLocalLlmConfig(cfg: LocalLlmConfig, opts: Opts = {}): void {
  if (!isLoopbackUrl(cfg.url)) throw new Error("the local model URL must be on this machine (localhost or 127.0.0.1)");
  writeConfig({ [URL_VAR]: cfg.url.replace(/\/+$/, ""), [MODEL_VAR]: cfg.model }, opts);
}

/** Saves the name personify uses for you in messages to the agent. */
export function saveUserName(name: string, opts: Opts = {}): void {
  writeConfig({ [USER_NAME_VAR]: name.replace(/[^\p{L}\p{N} .'-]/gu, "").trim().slice(0, 40) }, opts);
}

/** Sets these keys in the config file (mode 0600), keeping every other line. */
function writeConfig(values: Record<string, string>, opts: Opts): void {
  const path = configPath(opts.dir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let existing = "";
  try {
    existing = readFileSync(path, "utf8");
  } catch {
    /* new file */
  }
  const names = Object.keys(values).join("|");
  const kept = existing
    .split(/\r?\n/)
    .filter((l) => !new RegExp(`^\\s*(?:export\\s+)?(?:${names})\\s*=`).test(l))
    .join("\n")
    .replace(/\n+$/, "");
  const lines = [kept, ...Object.entries(values).map(([k, v]) => `${k}=${v}`)].filter((l) => l.length > 0);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${lines.join("\n")}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

/** Removes reasoning a thinking model may put in its answer, so JSON parsing sees only the answer. */
export function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/^[\s\S]*?<\/think>/i, "").trim();
}

/** Is this error an AbortSignal timeout? */
const isTimeout = (e: unknown): boolean => e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");

/**
 * An LlmClient backed by a local server. The `model` argument callers pass (the Claude model
 * the label LOCAL_MODEL) is ignored: every call goes to the one local model.
 *
 * Ollama gets its native /api/chat with `think: false`: thinking models (qwen3.5) otherwise spend
 * the whole token budget reasoning and return an empty answer. Any other server (LM Studio,
 * llama.cpp) gets /v1/chat/completions. Ollama is recognised by answering /api/tags; a probe that
 * fails is not remembered, so a server that is still starting is retried on the next call.
 * <think> blocks are stripped from the answer either way, as a fallback.
 *
 * DETERMINISTIC: every call asks for temperature 0 (and a fixed seed), so the same prompt gets the
 * same answer. Without it the server's sampling default made one action score 10%, 25% and 99%.
 */
export function createLocalLlm(cfg: LocalLlmConfig, fetchImpl: FetchLike = defaultFetch(), timeoutMs = CALL_TIMEOUT_MS): LlmClient {
  if (!isLoopbackUrl(cfg.url)) throw new Error("the local model URL must be on this machine (localhost or 127.0.0.1)");
  const base = cfg.url.replace(/\/+$/, "");
  let ollama: boolean | undefined;
  const isOllama = async (): Promise<boolean> => {
    if (ollama !== undefined) return ollama;
    try {
      const res = await fetchImpl(`${base}/api/tags`, { method: "GET", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      // Only Ollama answers /api/tags with {"models": [...]}; a server that 200s everything is not Ollama.
      const body = res.ok ? await res.json() : undefined;
      return (ollama = isObj(body) && Array.isArray(body.models));
    } catch {
      return false;
    }
  };
  const post = async (path: string, payload: unknown): Promise<unknown> => {
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      if (isTimeout(e)) throw new Error(`local model timed out after ${Math.round(timeoutMs / 1000)}s`);
      throw e;
    }
    if (!res.ok) throw new Error(`local model returned HTTP ${res.status}`);
    try {
      return await res.json();
    } catch (e) {
      if (isTimeout(e)) throw new Error(`local model timed out after ${Math.round(timeoutMs / 1000)}s`);
      throw e;
    }
  };
  return {
    name: `local:${cfg.model}`,
    async complete({ system, user, maxTokens }) {
      const messages = [
        { role: "system", content: system },
        { role: "user", content: user },
      ];
      if (await isOllama()) {
        const body = (await post("/api/chat", {
          model: cfg.model,
          messages,
          stream: false,
          think: false,
          options: { num_predict: maxTokens, temperature: 0, seed: 0 },
        })) as { message?: { content?: unknown } };
        const content = body.message?.content;
        return typeof content === "string" ? stripThinking(content) : "";
      }
      const body = (await post("/v1/chat/completions", { model: cfg.model, messages, max_tokens: maxTokens, temperature: 0, seed: 0, stream: false })) as {
        choices?: Array<{ message?: { content?: unknown } }>;
      };
      const content = body.choices?.[0]?.message?.content;
      return typeof content === "string" ? stripThinking(content) : "";
    },
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/**
 * The models the local server has, or null when nothing answers at `url`.
 * Tries the OpenAI-compatible list first, then Ollama's own.
 */
export async function listLocalModels(url: string, fetchImpl: FetchLike = defaultFetch()): Promise<string[] | null> {
  if (!isLoopbackUrl(url)) return null;
  const base = url.replace(/\/+$/, "");
  const get = async (path: string): Promise<unknown> => {
    try {
      const res = await fetchImpl(`${base}${path}`, { method: "GET", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      return res.ok ? await res.json() : undefined;
    } catch {
      return undefined;
    }
  };
  const openai = await get("/v1/models");
  if (isObj(openai) && Array.isArray(openai.data)) {
    return openai.data.flatMap((m) => (isObj(m) && typeof m.id === "string" ? [m.id] : []));
  }
  const ollama = await get("/api/tags");
  if (isObj(ollama) && Array.isArray(ollama.models)) {
    return ollama.models.flatMap((m) => (isObj(m) && typeof m.name === "string" ? [m.name] : []));
  }
  return null;
}

/** The model to use from what's installed: the wanted one if present, else the best known family, else the first. */
export function pickModel(installed: string[], wanted: string = DEFAULT_LOCAL_MODEL): string | undefined {
  if (installed.length === 0) return undefined;
  const norm = (s: string) => s.toLowerCase().replace(/:latest$/, "");
  const exact = installed.find((m) => norm(m) === norm(wanted));
  if (exact) return exact;
  for (const family of PREFERRED_FAMILIES) {
    const hit = installed.find((m) => norm(m).startsWith(family));
    if (hit) return hit;
  }
  return installed.find((m) => !/embed/i.test(m));
}

export type LocalStatus =
  | { kind: "ready"; url: string; model: string }
  | { kind: "no_model"; url: string; wanted: string }
  | { kind: "no_server"; url: string; wanted: string };

/** Is a local model ready to use? Picks an installed model when the configured one is missing. */
export async function probeLocalLlm(opts: Opts = {}, fetchImpl: FetchLike = defaultFetch()): Promise<LocalStatus> {
  const cfg = resolveLocalLlmConfig(opts);
  const installed = await listLocalModels(cfg.url, fetchImpl);
  if (installed === null) return { kind: "no_server", url: cfg.url, wanted: cfg.model };
  const model = pickModel(installed, cfg.model);
  return model ? { kind: "ready", url: cfg.url, model } : { kind: "no_model", url: cfg.url, wanted: cfg.model };
}

/** A client for the daemon, from saved settings, without probing. Undefined if the settings are unusable. */
export function localLlmFromConfig(opts: Opts = {}): LlmClient | undefined {
  try {
    const { url, model } = resolveLocalLlmConfig(opts);
    return createLocalLlm({ url, model });
  } catch {
    return undefined;
  }
}

/** The name to use in messages to the agent: opt-in, from the environment or the config file. */
export function userName(opts: Opts = {}): string {
  const raw = (opts.env ?? process.env)[USER_NAME_VAR] || readConfig(opts.dir)[USER_NAME_VAR] || "";
  const name = raw.replace(/[^\p{L}\p{N} .'-]/gu, "").trim().slice(0, 40);
  return name || "the user";
}
