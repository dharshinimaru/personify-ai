/**
 * The local model step of `personify init`, and `personify model`.
 *
 * The individual version learns rules with a model on the user's own machine (Ollama, LM Studio,
 * llama.cpp). No account, no API key, nothing leaves the machine. Without a local model, hooks and
 * shadow logging still work; only rule learning waits.
 */
import {
  DEFAULT_LOCAL_MODEL,
  createLocalLlm,
  probeLocalLlm,
  resolveLocalLlmConfig,
  saveLocalLlmConfig,
  type LocalStatus,
} from "../engine/localLlm.js";
import type { LlmClient } from "../engine/llm.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";

type Printer = Pick<Prompter, "print">;

export type Probe = (opts: { dir: string }) => Promise<LocalStatus>;

const defaultProbe: Probe = (opts) => probeLocalLlm(opts);

export function setupHint(s: LocalStatus): string[] {
  if (s.kind === "no_server") {
    return [
      `  No local model found at ${s.url}.`,
      "  To learn rules from your history, install Ollama (https://ollama.com), then run:",
      `    ollama pull ${s.wanted}`,
      "    personify init",
      "  Until then, hooks still work and it keeps watching. Nothing is sent anywhere.",
    ];
  }
  if (s.kind === "no_model") {
    return [
      `  A model server is running at ${s.url}, but it has no model yet. Run:`,
      `    ollama pull ${s.wanted}`,
      "    personify init",
    ];
  }
  return [`  Using ${s.model}, running on this machine. Nothing is sent anywhere.`];
}

/** Finds a local model, saves the choice, and returns a client for it (undefined if none is ready). */
export async function localModelStep(io: Printer, env: CliEnv, probe: Probe = defaultProbe): Promise<LlmClient | undefined> {
  const status = await probe({ dir: env.personifyDir });
  for (const l of setupHint(status)) io.print(l);
  if (status.kind !== "ready") return undefined;
  try {
    saveLocalLlmConfig({ url: status.url, model: status.model }, { dir: env.personifyDir });
  } catch {
    /* settings not saved; this run still uses the model */
  }
  return createLocalLlm({ url: status.url, model: status.model });
}

export async function modelCommand(args: string[], env: CliEnv, probe: Probe = defaultProbe): Promise<{ code: number; lines: string[] }> {
  const [sub, value] = args;
  if (sub === undefined) {
    const cfg = resolveLocalLlmConfig({ dir: env.personifyDir });
    const status = await probe({ dir: env.personifyDir });
    const from = cfg.source === "env" ? "environment" : cfg.source === "config" ? "~/.personify/config" : "default";
    return {
      code: 0,
      lines: ["personify model", "", `  Model   ${cfg.model} (${from})`, `  Server  ${cfg.url}`, "", ...setupHint(status)],
    };
  }
  if (sub === "set" && value) {
    const cfg = resolveLocalLlmConfig({ dir: env.personifyDir });
    try {
      saveLocalLlmConfig({ url: cfg.url, model: value }, { dir: env.personifyDir });
    } catch (e) {
      return { code: 1, lines: [`  ${(e as Error).message}`] };
    }
    return { code: 0, lines: [`  Model set to ${value}. Run \`personify init\` to learn rules with it.`] };
  }
  if (sub === "url" && value) {
    const cfg = resolveLocalLlmConfig({ dir: env.personifyDir });
    try {
      saveLocalLlmConfig({ url: value, model: cfg.model }, { dir: env.personifyDir });
    } catch (e) {
      return { code: 1, lines: [`  ${(e as Error).message}`] };
    }
    return { code: 0, lines: [`  Model server set to ${value.replace(/\/+$/, "")}.`] };
  }
  return {
    code: 1,
    lines: [
      "usage: personify model                 show the local model and whether it's ready",
      `       personify model set <name>      use another model (default ${DEFAULT_LOCAL_MODEL})`,
      "       personify model url <url>       use another local server (e.g. http://127.0.0.1:1234 for LM Studio)",
    ],
  };
}
