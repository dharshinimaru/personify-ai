import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { frontierClient } from "../src/bench/frontierBaseline.js";

const dir = mkdtempSync(join(tmpdir(), "personify-bench-"));
const ask = { model: "local", system: "s", user: "u", maxTokens: 50 };

describe("the offline cloud baseline", () => {
  it("caches answers and counts spend across runs, without a real request", async () => {
    let calls = 0;
    const fetchFn = (async () => (calls++, new Response(JSON.stringify({ content: [{ type: "text", text: "yes" }], usage: { input_tokens: 1000, output_tokens: 100 } })))) as typeof fetch;
    const a = frontierClient({ apiKey: "test", cacheDir: dir, fetchFn });
    expect(await a.complete(ask)).toBe("yes");
    const b = frontierClient({ apiKey: "test", cacheDir: dir, fetchFn });
    expect(await b.complete(ask)).toBe("yes");
    expect(calls).toBe(1);
    expect(b.spent()).toBeCloseTo(0.00015);
  });

  it("refuses to send once the cap could be crossed", async () => {
    let calls = 0;
    const c = frontierClient({ apiKey: "test", cacheDir: join(dir, "capped"), capUsd: 0.00001, fetchFn: (async () => (calls++, new Response("{}"))) as typeof fetch });
    await expect(c.complete(ask)).rejects.toThrow("spend cap");
    expect(calls).toBe(0);
  });
});
