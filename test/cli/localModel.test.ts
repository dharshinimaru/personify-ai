import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { localModelStep, modelCommand, type Probe } from "../../src/cli/localModel.js";
import { scriptedPrompter } from "../../src/cli/io.js";
import { tempHome } from "./helpers.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

const probeOf = (s: Awaited<ReturnType<Probe>>): Probe => async () => s;

describe("localModelStep", () => {
  it("uses and saves a ready model", async () => {
    t = tempHome();
    const io = scriptedPrompter([]);
    const llm = await localModelStep(io, t.env, probeOf({ kind: "ready", url: "http://127.0.0.1:11434", model: "qwen3.5:4b" }));
    expect(llm).toBeDefined();
    expect(io.out.join("\n")).toContain("Using qwen3.5:4b, running on this machine");
    expect(readFileSync(join(t.env.personifyDir, "config"), "utf8")).toContain("PERSONIFY_LLM_MODEL=qwen3.5:4b");
  });

  it("explains how to get a model when no server is running, and learns nothing", async () => {
    t = tempHome();
    const io = scriptedPrompter([]);
    const llm = await localModelStep(io, t.env, probeOf({ kind: "no_server", url: "http://127.0.0.1:11434", wanted: "qwen3.5:4b" }));
    expect(llm).toBeUndefined();
    const out = io.out.join("\n");
    expect(out).toContain("https://ollama.com");
    expect(out).toContain("ollama pull qwen3.5:4b");
    expect(out).toContain("Nothing is sent anywhere");
  });

  it("asks for a pull when the server has no model", async () => {
    t = tempHome();
    const io = scriptedPrompter([]);
    expect(await localModelStep(io, t.env, probeOf({ kind: "no_model", url: "http://127.0.0.1:11434", wanted: "qwen3.5:4b" }))).toBeUndefined();
    expect(io.out.join("\n")).toContain("ollama pull qwen3.5:4b");
  });
});

describe("personify model", () => {
  it("shows the model and its status", async () => {
    t = tempHome();
    const r = await modelCommand([], t.env, probeOf({ kind: "ready", url: "http://127.0.0.1:11434", model: "qwen3.5:4b" }));
    expect(r.code).toBe(0);
    expect(r.lines.join("\n")).toContain("Model   qwen3.5:4b (default)");
  });

  it("sets a model and a local server, and refuses a remote one", async () => {
    t = tempHome();
    expect((await modelCommand(["set", "phi4"], t.env)).code).toBe(0);
    expect((await modelCommand(["url", "http://127.0.0.1:1234"], t.env)).code).toBe(0);
    const text = readFileSync(join(t.env.personifyDir, "config"), "utf8");
    expect(text).toContain("PERSONIFY_LLM_MODEL=phi4");
    expect(text).toContain("PERSONIFY_LLM_URL=http://127.0.0.1:1234");
    expect((await modelCommand(["url", "https://example.com"], t.env)).code).toBe(1);
  });

  it("prints usage for anything else", async () => {
    t = tempHome();
    expect((await modelCommand(["nope"], t.env)).code).toBe(1);
  });
});
