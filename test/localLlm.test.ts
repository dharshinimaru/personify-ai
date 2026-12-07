import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_LOCAL_MODEL,
  DEFAULT_LOCAL_URL,
  createLocalLlm,
  listLocalModels,
  pickModel,
  probeLocalLlm,
  resolveLocalLlmConfig,
  saveLocalLlmConfig,
  stripThinking,
} from "../src/engine/localLlm.js";

type Call = { url: string; init: { method: string; body?: string } };

function fakeFetch(routes: Record<string, { status?: number; body: unknown } | "refuse">, calls: Call[] = []) {
  return async (url: string, init: { method: string; body?: string }) => {
    calls.push({ url, init });
    const path = new URL(url).pathname;
    const r = routes[path];
    if (r === undefined || r === "refuse") throw new Error("ECONNREFUSED");
    const status = r.status ?? 200;
    return { ok: status >= 200 && status < 300, status, json: async () => r.body };
  };
}

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});
const tmp = (): string => (dir = mkdtempSync(join(tmpdir(), "personify-llm-")));

describe("createLocalLlm", () => {
  it("sends system and user messages to the local chat endpoint and returns the text", async () => {
    const calls: Call[] = [];
    const fetch = fakeFetch({ "/v1/chat/completions": { body: { choices: [{ message: { content: '[{"text":"x"}]' } }] } } }, calls);
    const llm = createLocalLlm({ url: "http://127.0.0.1:11434/", model: "qwen3.5:4b" }, fetch);
    const out = await llm.complete({ model: "claude-haiku-5-5", system: "sys", user: "usr", maxTokens: 100 });
    expect(out).toBe('[{"text":"x"}]');
    const chat = calls.find((c) => c.init.method === "POST")!;
    expect(chat.url).toBe("http://127.0.0.1:11434/v1/chat/completions");
    const body = JSON.parse(chat.init.body!);
    expect(body.model).toBe("qwen3.5:4b"); // the caller's Claude model name is ignored
    expect(body.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "usr" },
    ]);
    expect(body.max_tokens).toBe(100);
    expect(body).toMatchObject({ temperature: 0, seed: 0 }); // deterministic: same prompt, same answer
  });

  it("uses Ollama's native chat with think:false when the server is Ollama", async () => {
    const calls: Call[] = [];
    const fetch = fakeFetch({ "/api/tags": { body: { models: [] } }, "/api/chat": { body: { message: { content: '{"p":0.9}' } } } }, calls);
    const llm = createLocalLlm({ url: "http://127.0.0.1:11434", model: "qwen3.5:4b" }, fetch);
    expect(await llm.complete({ model: "x", system: "sys", user: "usr", maxTokens: 400 })).toBe('{"p":0.9}');
    const chat = calls.find((c) => c.url.endsWith("/api/chat"))!;
    const body = JSON.parse(chat.init.body!);
    expect(body).toMatchObject({ model: "qwen3.5:4b", think: false, stream: false, options: { num_predict: 400, temperature: 0, seed: 0 } });
    expect(body.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "usr" },
    ]);
    expect(calls.some((c) => c.url.endsWith("/v1/chat/completions"))).toBe(false);
  });

  it("probes for Ollama once, and still strips <think> from its answer", async () => {
    const calls: Call[] = [];
    const fetch = fakeFetch({ "/api/tags": { body: { models: [] } }, "/api/chat": { body: { message: { content: "<think>x</think>{}" } } } }, calls);
    const llm = createLocalLlm({ url: "http://127.0.0.1:11434", model: "m" }, fetch);
    expect(await llm.complete({ model: "x", system: "", user: "", maxTokens: 1 })).toBe("{}");
    await llm.complete({ model: "x", system: "", user: "", maxTokens: 1 });
    expect(calls.filter((c) => c.url.endsWith("/api/tags"))).toHaveLength(1);
  });

  it("a server that answers /api/tags without a model list is not treated as Ollama", async () => {
    const calls: Call[] = [];
    const fetch = fakeFetch({ "/api/tags": { body: { hello: 1 } }, "/v1/chat/completions": { body: { choices: [{ message: { content: "ok" } }] } } }, calls);
    const llm = createLocalLlm({ url: "http://127.0.0.1:1234", model: "m" }, fetch);
    expect(await llm.complete({ model: "x", system: "", user: "", maxTokens: 1 })).toBe("ok");
    expect(calls.some((c) => c.url.endsWith("/api/chat"))).toBe(false);
  });

  it("an Ollama HTTP error throws", async () => {
    const fetch = fakeFetch({ "/api/tags": { body: { models: [] } }, "/api/chat": { status: 500, body: {} } });
    const llm = createLocalLlm({ url: "http://127.0.0.1:11434", model: "m" }, fetch);
    await expect(llm.complete({ model: "x", system: "", user: "", maxTokens: 1 })).rejects.toThrow(/HTTP 500/);
  });

  it("says 'timed out' when the call is aborted by the timeout", async () => {
    const fetch = (async (url: string) => {
      if (url.endsWith("/api/tags")) throw new Error("ECONNREFUSED");
      throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    }) as never;
    const llm = createLocalLlm({ url: "http://127.0.0.1:1234", model: "m" }, fetch, 5000);
    await expect(llm.complete({ model: "x", system: "", user: "", maxTokens: 1 })).rejects.toThrow(/timed out after 5s/);
  });

  it("strips thinking blocks", async () => {
    const fetch = fakeFetch({ "/v1/chat/completions": { body: { choices: [{ message: { content: "<think>hmm</think>\n{}" } }] } } });
    const llm = createLocalLlm({ url: "http://localhost:11434", model: "m" }, fetch);
    expect(await llm.complete({ model: "x", system: "", user: "", maxTokens: 1 })).toBe("{}");
  });

  it("throws on an HTTP error so callers can skip", async () => {
    const fetch = fakeFetch({ "/v1/chat/completions": { status: 500, body: {} } });
    const llm = createLocalLlm({ url: "http://127.0.0.1:11434", model: "m" }, fetch);
    await expect(llm.complete({ model: "x", system: "", user: "", maxTokens: 1 })).rejects.toThrow(/HTTP 500/);
  });

  it("refuses a server that isn't on this machine", () => {
    expect(() => createLocalLlm({ url: "https://api.example.com", model: "m" })).toThrow(/this machine/);
  });
});

describe("stripThinking", () => {
  it("drops closed and unclosed-start thinking", () => {
    expect(stripThinking("<think>a</think>b")).toBe("b");
    expect(stripThinking("reasoning...</think>\n[1]")).toBe("[1]");
    expect(stripThinking("[1]")).toBe("[1]");
  });
});

describe("listLocalModels", () => {
  it("reads the OpenAI-compatible list", async () => {
    const fetch = fakeFetch({ "/v1/models": { body: { data: [{ id: "qwen3.5:4b" }, { id: "llama3.2" }] } } });
    expect(await listLocalModels("http://127.0.0.1:11434", fetch)).toEqual(["qwen3.5:4b", "llama3.2"]);
  });

  it("falls back to Ollama's tag list", async () => {
    const fetch = fakeFetch({ "/v1/models": { status: 404, body: {} }, "/api/tags": { body: { models: [{ name: "qwen3:8b" }] } } });
    expect(await listLocalModels("http://127.0.0.1:11434", fetch)).toEqual(["qwen3:8b"]);
  });

  it("returns null when nothing answers", async () => {
    expect(await listLocalModels("http://127.0.0.1:11434", fakeFetch({}))).toBeNull();
  });

  it("never probes a remote host", async () => {
    const calls: Call[] = [];
    expect(await listLocalModels("https://example.com", fakeFetch({}, calls))).toBeNull();
    expect(calls).toHaveLength(0);
  });
});

describe("pickModel", () => {
  it("prefers the wanted model, then known families, skipping embedding models", () => {
    expect(pickModel(["llama3.2", "qwen3.5:4b"], "qwen3.5:4b")).toBe("qwen3.5:4b");
    expect(pickModel(["qwen3.5:4b:latest".replace(":latest", "")], "qwen3.5:4b")).toBe("qwen3.5:4b");
    expect(pickModel(["mistral", "qwen3:8b"])).toBe("qwen3:8b");
    expect(pickModel(["nomic-embed-text", "phi4"])).toBe("phi4");
    expect(pickModel([])).toBeUndefined();
  });
});

describe("settings", () => {
  it("defaults to Ollama on this machine", () => {
    const cfg = resolveLocalLlmConfig({ dir: tmp(), env: {} });
    expect(cfg).toEqual({ url: DEFAULT_LOCAL_URL, model: DEFAULT_LOCAL_MODEL, source: "default" });
  });

  it("saves to the config file (0600), keeps other lines, and the environment wins", () => {
    const d = tmp();
    writeFileSync(join(d, "config"), "PERSONIFY_API_KEY=agk_x\n", { mode: 0o600 });
    saveLocalLlmConfig({ url: "http://127.0.0.1:1234/", model: "phi4" }, { dir: d });
    const text = readFileSync(join(d, "config"), "utf8");
    expect(text).toContain("PERSONIFY_API_KEY=agk_x");
    expect(text).toContain("PERSONIFY_LLM_URL=http://127.0.0.1:1234\n");
    if (process.platform !== "win32") expect(statSync(join(d, "config")).mode & 0o777).toBe(0o600);
    expect(resolveLocalLlmConfig({ dir: d, env: {} })).toEqual({ url: "http://127.0.0.1:1234", model: "phi4", source: "config" });
    expect(resolveLocalLlmConfig({ dir: d, env: { PERSONIFY_LLM_MODEL: "qwen3:8b" } }).model).toBe("qwen3:8b");
  });

  it("won't save a remote URL", () => {
    expect(() => saveLocalLlmConfig({ url: "https://evil.example", model: "m" }, { dir: tmp() })).toThrow(/this machine/);
  });
});

describe("probeLocalLlm", () => {
  it("reports ready, no model, or no server", async () => {
    const d = tmp();
    const ready = await probeLocalLlm({ dir: d, env: {} }, fakeFetch({ "/v1/models": { body: { data: [{ id: "qwen3:8b" }] } } }));
    expect(ready).toEqual({ kind: "ready", url: DEFAULT_LOCAL_URL, model: "qwen3:8b" });
    const empty = await probeLocalLlm({ dir: d, env: {} }, fakeFetch({ "/v1/models": { body: { data: [] } } }));
    expect(empty.kind).toBe("no_model");
    const none = await probeLocalLlm({ dir: d, env: {} }, fakeFetch({}));
    expect(none.kind).toBe("no_server");
  });
});

describe("audit naming", () => {
  it("names the local model, not the Claude model callers pass", () => {
    expect(createLocalLlm({ url: "http://127.0.0.1:11434", model: "qwen3.5:4b" }).name).toBe("local:qwen3.5:4b");
  });
});
