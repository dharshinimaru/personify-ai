/**
 * OFFLINE BENCHMARK ONLY: `personify eval` with a cloud model as the "agent with a memory file".
 * Nothing the daemon or the CLI loads imports this (test/noCloudLlm.test.ts walks the import graph).
 *
 *   node dist/bench/frontierBaseline.js --send-history [--json <file>] [--limit N] [--cap USD]
 *
 * It sends the memory file and short redacted case summaries to the Claude API, so it asks for the
 * flag. The key is read from the environment and never printed. Spend is capped (default $10) across
 * runs, and every answer is cached on disk so a rerun costs nothing.
 *
 * Plain fetch rather than the SDK: this package takes no model SDK as a dependency.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { evalCommand } from "../cli/eval.js";
import { makeEnv } from "../cli/env.js";
import { MODELS } from "../engine/benchModels.js";
import type { LlmClient } from "../engine/llm.js";

export const CAP_USD = 10;
/** Haiku 5.5, prompts up to 100K tokens: dollars per token. */
const PRICE = { input: 0.1 / 1e6, output: 0.5 / 1e6 };

export interface FrontierOptions {
  apiKey: string;
  cacheDir: string;
  capUsd?: number;
  fetchFn?: typeof fetch;
}

interface ApiMessage {
  content?: { type: string; text?: string }[];
  stop_reason?: string;
  usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
}

export function frontierClient(o: FrontierOptions): LlmClient & { spent(): number } {
  const cap = Math.min(o.capUsd ?? CAP_USD, CAP_USD);
  const send = o.fetchFn ?? fetch;
  mkdirSync(o.cacheDir, { recursive: true, mode: 0o700 });
  const spendFile = join(o.cacheDir, "spend.json");
  let spent = existsSync(spendFile) ? (JSON.parse(readFileSync(spendFile, "utf8")) as { usd: number }).usd : 0;
  const charge = (usd: number): void => {
    spent += usd;
    writeFileSync(spendFile, JSON.stringify({ usd: spent }), { mode: 0o600 });
  };

  return {
    name: MODELS.haiku,
    spent: () => spent,
    async complete({ system, user, maxTokens }) {
      const body = { model: MODELS.haiku, max_tokens: maxTokens, thinking: { type: "disabled" }, system, messages: [{ role: "user", content: user }] };
      const file = join(o.cacheDir, `${createHash("sha256").update(JSON.stringify(body)).digest("hex")}.json`);
      if (existsSync(file)) return (JSON.parse(readFileSync(file, "utf8")) as { text: string }).text;
      // Refused before sending if the worst case could cross the cap (a token is at least 2 characters here).
      const worst = ((system.length + user.length) / 2) * PRICE.input + maxTokens * PRICE.output;
      if (spent + worst > cap) throw new Error(`spend cap of $${cap} reached`);
      const res = await send("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": o.apiKey, "anthropic-version": "2023-06-01" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`model request failed (${res.status})`); // never the body or headers
      const msg = (await res.json()) as ApiMessage;
      const u = msg.usage ?? {};
      charge(((u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) * 1.25 + (u.cache_read_input_tokens ?? 0) * 0.1) * PRICE.input + (u.output_tokens ?? 0) * PRICE.output);
      if (msg.stop_reason === "refusal") throw new Error("model declined");
      const text = (msg.content ?? []).flatMap((b) => (b.type === "text" && b.text ? [b.text] : [])).join("");
      writeFileSync(file, JSON.stringify({ text }), { mode: 0o600 });
      return text;
    },
  };
}

async function main(argv: string[]): Promise<number> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!argv.includes("--send-history") || !apiKey) {
    console.log("usage: node dist/bench/frontierBaseline.js --send-history [--json <file>] [--limit N] [--cap USD]");
    console.log("Sends your memory file and redacted case summaries to the Claude API. Needs ANTHROPIC_API_KEY.");
    return 1;
  }
  const env = makeEnv(homedir());
  const capArg = argv.includes("--cap") ? Number(argv[argv.indexOf("--cap") + 1]) : CAP_USD;
  if (!Number.isFinite(capArg) || capArg <= 0) {
    console.log("--cap needs a dollar amount above 0.");
    return 1;
  }
  const cap = Math.min(capArg, CAP_USD);
  const baseline = frontierClient({ apiKey, cacheDir: join(env.personifyDir, "bench-cache"), capUsd: cap });
  // A dry run: `status` keeps showing the local comparison.
  const r = await evalCommand([...argv.filter((a) => a !== "--send-history"), "--dry-run"], env, { baseline, baselineName: MODELS.haiku });
  console.log(r.lines.join("\n"));
  console.log(`\n  Cloud spend so far: $${baseline.spent().toFixed(4)} (cap $${cap}).`);
  return r.code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.argv.slice(2)).then((code) => process.exit(code));
}
