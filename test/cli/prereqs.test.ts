import { afterEach, describe, expect, it } from "vitest";
import { scriptedPrompter } from "../../src/cli/io.js";
import { modelCheck, nodeCheck, type SystemChecks } from "../../src/cli/prereqs.js";
import { tempHome } from "./helpers.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

const checks = (over: Partial<SystemChecks> = {}): SystemChecks => ({
  nodeVersion: "22.0.0",
  hasOllama: () => true,
  models: async () => ["qwen3.5:4b"],
  pull: async () => true,
  client: () => ({ complete: async () => "OK" }),
  ...over,
});

describe("setup checks", () => {
  it("names the fix for an old Node", () => {
    const io = scriptedPrompter([]);
    expect(nodeCheck(io, "18.19.0")).toBe(false);
    expect(io.out.join("\n")).toContain("Node 20 or newer is needed (you have 18.19.0). Fix: ");
    expect(nodeCheck(io, "20.0.0")).toBe(true);
  });

  it("says Ollama isn't installed, or isn't running, with the command, until you quit", async () => {
    t = tempHome();
    const missing = scriptedPrompter(["q"]);
    expect(await modelCheck(missing, t.env, checks({ models: async () => null, hasOllama: () => false }))).toBeUndefined();
    expect(missing.out.join("\n")).toContain("Ollama isn't installed. Fix: brew install ollama");
    const stopped = scriptedPrompter(["q"]);
    expect(await modelCheck(stopped, t.env, checks({ models: async () => null }))).toBeUndefined();
    expect(stopped.out.join("\n")).toContain("Ollama isn't running. Fix: ollama serve");
  });

  it("Enter checks again and goes on once it works", async () => {
    t = tempHome();
    let tries = 0;
    const r = await modelCheck(scriptedPrompter([""]), t.env, checks({ models: async () => (tries++ ? ["qwen3.5:4b"] : null) }));
    expect(r?.cfg.model).toBe("qwen3.5:4b");
  });

  it("offers to download the missing model (default yes)", async () => {
    t = tempHome();
    let have: string[] = [];
    const io = scriptedPrompter([""]);
    const r = await modelCheck(io, t.env, checks({ models: async () => have, pull: async (m) => ((have = [m]), true) }));
    expect(r).toBeDefined();
    expect(io.out.join("\n")).toContain("Fix: ollama pull qwen3.5:4b");
    expect(io.out.join("\n")).toContain("Download the 4 GB model now? [Y/n]");
  });

  it("never loops on closed input or a failing model", async () => {
    t = tempHome();
    expect(await modelCheck(scriptedPrompter([]), t.env, checks({ models: async () => null }))).toBeUndefined();
    const bad = checks({ client: () => ({ complete: async () => Promise.reject(new Error("x")) }) });
    expect(await modelCheck(scriptedPrompter([]), t.env, bad)).toBeUndefined();
    expect(await modelCheck(scriptedPrompter([]), t.env, checks({ models: async () => [], pull: async () => false }), true)).toBeUndefined();
  });
});
