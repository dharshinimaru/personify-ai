import { describe, expect, it, vi } from "vitest";

const configureEngine = vi.fn();
const handle = vi.fn(async () => ({ action: "deny", reason: "r" }));
vi.mock("../src/engine/index.js", () => ({ handle, configureEngine }));

const { loadEngine } = await import("../src/daemon/engine.js");
const { openStore } = await import("../src/daemon/store.js");

describe("loadEngine with a real-shaped engine module", () => {
  it("returns the engine's handle and shares the daemon's store via configureEngine", async () => {
    const store = openStore(":memory:");
    const h = await loadEngine(store);
    expect(h).toBe(handle);
    // The daemon also hands the engine the model on this machine, never a cloud one.
    expect(configureEngine).toHaveBeenCalledWith({ store, llm: expect.objectContaining({ name: expect.stringMatching(/^local:/) }) });
    store.close();
  });

  it("does not configure when no store is given", async () => {
    configureEngine.mockClear();
    expect(await loadEngine()).toBe(handle);
    expect(configureEngine).not.toHaveBeenCalled();
  });

  it("survives a throwing configureEngine", async () => {
    configureEngine.mockImplementationOnce(() => {
      throw new Error("x");
    });
    const store = openStore(":memory:");
    expect(await loadEngine(store)).toBe(handle);
    store.close();
  });
});
