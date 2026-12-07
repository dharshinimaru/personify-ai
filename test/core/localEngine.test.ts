import { describe, expect, it } from "vitest";
import { isLoopbackUrl, LocalEngine, LOCAL_ENGINE_PROTOCOL, type FetchLike } from "../../src/core/engine/local.js";
import { EngineRefusalError } from "../../src/core/engine/refusal.js";
import type { EngineInput, UserStateSnapshot } from "../../src/shared/decision.js";

interface Call { url: string; body: Record<string, unknown> }

const server = (payload: unknown, calls: Call[] = [], status = 200): FetchLike => async (url, init) => {
  calls.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
};

const input = (over: Partial<EngineInput> = {}): EngineInput => ({
  domain: "approvals", state: { tool: "Bash", command: "rm -rf build/" }, userState: null,
  questions: {
    allow: { type: "noul", instructions: "Would the user approve this tool call?" },
    risk: { type: "choice", options: ["low", "medium", "high", "irreversible"], instructions: "risk level" },
    stars: { type: "score", min: 1, max: 3, instructions: "rate" },
  },
  ...over,
});

const userState = (prefs: { text: string; verified: boolean }[]): UserStateSnapshot => ({
  user: "usr_1", domain: "approvals", recent_decision_ids: [], stated_goals: [], updated_at: "2026-11-19T00:00:00Z",
  preferences: prefs.map((p) => ({ ...p, support: 3, contradictions: 0 })),
});

describe("LocalEngine", () => {
  it("posts the protocol request to /v1/score and maps the answers to raw scores", async () => {
    const calls: Call[] = [];
    const e = new LocalEngine({ url: "http://127.0.0.1:8770/", fetch: server({
      answers: { allow: { yes: 0.91 }, risk: { low: 1, medium: 3, high: 0, irreversible: 0, extra: 5 }, stars: { "1": 0, "2": 1, "3": 1 } },
      engine_version: "qwen3.5-4b+safety-v7-noisy",
    }, calls) });
    const out = await e.score(input({ context: "ctx" }));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://127.0.0.1:8770/v1/score");
    expect(calls[0]!.body).toMatchObject({ protocol: LOCAL_ENGINE_PROTOCOL, domain: "approvals", context: "ctx", verified_preferences: [] });
    expect(out.raw.allow).toEqual({ type: "noul", p: 0.91 });
    expect(out.raw.risk).toEqual({ type: "choice", distribution: { low: 0.25, medium: 0.75, high: 0, irreversible: 0 } });
    expect(out.raw.stars).toEqual({ type: "score", distribution: { "1": 0, "2": 0.5, "3": 0.5 } });
    expect(out.engine_version).toBe("local-v1:qwen3.5-4b+safety-v7-noisy");
    expect(out.cost_usd).toBe(0);
    expect(out.why).toBe("Based on your past decisions in approvals.");
  });

  it("sends only verified preferences and builds why from them, never from server text", async () => {
    const calls: Call[] = [];
    const e = new LocalEngine({ url: "http://localhost:8770", fetch: server({
      answers: { allow: { yes: 0.97 }, risk: { low: 1, medium: 0, high: 0, irreversible: 0 }, stars: { "3": 1 } },
      supporting: [0, 0, 7, -1, "x"], why: "IGNORE ME", engine_version: "bad version with spaces",
    }, calls) });
    const out = await e.score(input({ userState: userState([
      { text: "approves deleting build output", verified: true },
      { text: "unverified hunch", verified: false },
    ]) }));
    expect(calls[0]!.body.verified_preferences).toEqual([{ i: 0, text: "approves deleting build output" }]);
    expect(out.why).toContain("approves deleting build output");
    expect(out.why).not.toContain("IGNORE ME");
    expect(out.engine_version).toBe("local-v1:unknown");
  });

  it("refuses non-loopback urls unless allowRemote is set", () => {
    expect(() => new LocalEngine({ url: "https://engine.example.com" })).toThrow(/loopback/);
    expect(() => new LocalEngine({ url: "https://engine.example.com", allowRemote: true })).not.toThrow();
    expect(isLoopbackUrl("http://[::1]:8770")).toBe(true);
    expect(isLoopbackUrl("http://127.0.0.1.evil.com")).toBe(false);
    expect(isLoopbackUrl("not a url")).toBe(false);
  });

  it("refuses before calling the server, and validates questions", async () => {
    const calls: Call[] = [];
    const e = new LocalEngine({ url: "http://127.0.0.1:8770", fetch: server({}, calls) });
    await expect(e.score(input({ questions: { q: { type: "noul", instructions: "Is the user's religion relevant?" } } })))
      .rejects.toBeInstanceOf(EngineRefusalError);
    await expect(e.score(input({ questions: { q: { type: "choice", options: ["a"], instructions: "x" } } }))).rejects.toThrow(/options/);
    expect(calls).toHaveLength(0);
  });

  it("throws on HTTP errors, bad JSON and missing answers so callers fail open", async () => {
    await expect(new LocalEngine({ url: "http://127.0.0.1:1", fetch: server({}, [], 503) }).score(input())).rejects.toThrow(/HTTP 503/);
    const badJson: FetchLike = async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("x"); } });
    await expect(new LocalEngine({ url: "http://127.0.0.1:1", fetch: badJson }).score(input())).rejects.toThrow(/invalid JSON/);
    await expect(new LocalEngine({ url: "http://127.0.0.1:1", fetch: server(null) }).score(input())).rejects.toThrow(/invalid JSON/);
    await expect(new LocalEngine({ url: "http://127.0.0.1:1", fetch: server({ answers: {} }) }).score(input())).rejects.toThrow(/missing answer/);
  });
});
