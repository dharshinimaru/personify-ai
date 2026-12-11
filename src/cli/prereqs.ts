/**
 * Part of init: Node, Ollama, and the model. Each thing that's wrong gets one line with the exact
 * command that fixes it, `personify init` carries on without it; the older loop that waits is kept for callers that need the model.
 *
 * Reads only Personify's own model setting; nothing of the user's is touched before consent.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createLocalLlm, DEFAULT_LOCAL_MODEL, DEFAULT_LOCAL_URL, listLocalModels, resolveLocalLlmConfig, type LocalLlmConfig } from "../engine/localLlm.js";
import type { LlmClient } from "../engine/llm.js";
import { onPath } from "./connect.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";

export const MIN_NODE = 20;

export interface SystemChecks {
  nodeVersion: string;
  hasOllama(): boolean;
  /** Installed model names; null when no server answers. */
  models(url: string): Promise<string[] | null>;
  /** Downloads a model, showing progress. */
  pull(model: string, url: string): Promise<boolean>;
  client(cfg: LocalLlmConfig): LlmClient;
}

export const realChecks: SystemChecks = {
  nodeVersion: process.versions.node,
  hasOllama: () => onPath("ollama") || existsSync("/Applications/Ollama.app"),
  models: (url) => listLocalModels(url),
  pull: (model, url) =>
    new Promise((resolve) => {
      // `ollama pull` draws its own progress bar. No stdin: it must not eat the answers to our questions.
      const child = spawn("ollama", ["pull", model], { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, OLLAMA_HOST: new URL(url).host } });
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
    }),
  client: (cfg) => createLocalLlm(cfg),
};

export function nodeCheck(io: Prompter, version: string): boolean {
  if (Number(version.split(".")[0]) >= MIN_NODE) {
    io.print(`  ✓ Node ${version}`);
    return true;
  }
  io.print(`  ✗ Node ${MIN_NODE} or newer is needed (you have ${version}). Fix: brew install node`);
  return false;
}

const same = (a: string, b: string): boolean => a.toLowerCase().replace(/:latest$/, "") === b.toLowerCase().replace(/:latest$/, "");

/** The ready model and its client, or undefined when the user quits (or, with --yes, it can't be fixed). */
export async function modelCheck(
  io: Prompter,
  env: CliEnv,
  checks: SystemChecks,
  yes = false,
  /** init: one line when it works, and a problem says what to run instead of waiting. */
  brief = false,
): Promise<{ llm: LlmClient; cfg: LocalLlmConfig } | undefined> {
  const { url, model } = resolveLocalLlmConfig({ dir: env.personifyDir });
  let pullFailed = false;
  const again = async (): Promise<boolean> => {
    if (yes || brief) return false;
    const a = (await io.ask("Press Enter to check again, or q to quit:")).toLowerCase();
    return a !== "q" && !io.eof();
  };
  for (;;) {
    const installed = await checks.models(url);
    if (installed === null) {
      if (url !== DEFAULT_LOCAL_URL) {
        io.print(`  ✗ No model server is answering at ${url}. Fix: start it, or run: personify model url ${DEFAULT_LOCAL_URL}`);
      } else if (!checks.hasOllama()) {
        io.print("  ✗ Ollama isn't installed. Fix: brew install ollama && brew services start ollama   (or https://ollama.com/download)");
      } else {
        io.print("  ✗ Ollama isn't running. Fix: ollama serve   (or open the Ollama app)");
      }
      if (await again()) continue;
      return undefined;
    }
    if (!brief) io.print("  ✓ Ollama is running");
    if (!installed.some((m) => same(m, model))) {
      io.print(`  ✗ The model ${model} isn't downloaded. Fix: ollama pull ${model}`);
      const size = model === DEFAULT_LOCAL_MODEL ? "the 4 GB model" : model;
      const download = async (): Promise<boolean> =>
        io.select
          ? (await io.select({ intro: [`  Download ${size} now?`], options: [{ label: "Yes, download", value: true, key: "y" }, { label: "Not now", value: false, key: "n" }] })) === true
          : io.confirm(`  Download ${size} now?`, true);
      if (!pullFailed && (yes || (await download()))) {
        if (yes) io.print(`  --yes: downloading ${size}.`);
        if (await checks.pull(model, url)) continue;
        pullFailed = true;
        io.print(`  The download didn't finish. Try it yourself: ollama pull ${model}`);
      }
      if (await again()) {
        pullFailed = false;
        continue;
      }
      return undefined;
    }
    const llm = checks.client({ url, model });
    try {
      await llm.complete({ model, system: "Reply with the word OK.", user: "Are you there?", maxTokens: 5 });
    } catch {
      io.print(`  ✗ ${model} is downloaded but didn't answer. Fix: ollama run ${model} "hi"`);
      if (await again()) continue;
      return undefined;
    }
    io.print(brief ? `  ✓ Local model ready (${model})` : `  ✓ ${model} answers, on this machine`);
    return { llm, cfg: { url, model } };
  }
}
