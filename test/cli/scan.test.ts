import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LlmClient } from "../../src/engine/llm.js";
import { createAuditLog } from "../../src/ingest/privacy/audit.js";
import { detect } from "../../src/cli/detect.js";
import { projectDirFor } from "./helpers.js";
import { persistLearned, scan, scrubDecision } from "../../src/cli/scan.js";
import { openStore } from "../../src/daemon/store.js";
import { makeRepo, tempHome } from "./helpers.js";

const FIXTURE = new URL("../fixtures/transcripts/correction.jsonl", import.meta.url);
let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

function seed(cwd: string, _project: string, session: string): string {
  const raw = readFileSync(FIXTURE, "utf8").replaceAll("/home/test/proj-alpha", cwd).replaceAll("sess-alpha-0001", session);
  const dir = join(t.env.claudeProjectsDir, projectDirFor(cwd));
  mkdirSync(dir, { recursive: true });
  const f = join(dir, `${session}.jsonl`);
  writeFileSync(f, raw);
  return f;
}

function mockLlm(calls: string[]): LlmClient {
  return {
    async complete({ user }) {
      calls.push(user);
      const idx = [...user.matchAll(/"i":(\d+)/g)].map((m) => Number(m[1]));
      return JSON.stringify([{ text: "Prefer the stdlib over new dependencies", scope: "global", strength: "weak", sourceIndexes: idx }]);
    },
  };
}

describe("scan", () => {
  it("ingests only included repos, audits reads, learns rules, never stores raw text", async () => {
    t = tempHome();
    const inc = makeRepo(t.home, "included");
    const exc = makeRepo(t.home, "excluded");
    seed(inc, "p1", "s1");
    seed(inc, "p1", "s1b"); // two decisions of one type are needed to form a rule cluster
    seed(exc, "p2", "s2");
    const audit = createAuditLog({ path: t.env.auditPath });
    const detection = await detect(t.env);
    const calls: string[] = [];
    const r = await scan({ env: t.env, audit, detection, includedRepos: [inc], llm: mockLlm(calls) });

    expect(r.stats.transcriptsRead).toBe(2);
    expect(r.stats.reposScanned).toBe(1);
    expect(r.decisions.length).toBeGreaterThan(0);
    expect(r.decisions.every((d) => d.context.repo === "included")).toBe(true);
    expect(r.rules.length).toBeGreaterThan(0);

    const entries = audit.read();
    expect(entries.filter((e) => e.kind === "model_call").length).toBe(calls.length);
    const reads = entries.filter((e) => e.kind === "file_read" && e.purpose.startsWith("scan"));
    expect(reads).toHaveLength(2);
    // the excluded repo's transcript was never opened for scanning
    expect(JSON.stringify(reads)).not.toContain("s2.jsonl");
    // audit log carries sizes/hashes only
    expect(JSON.stringify(entries)).not.toContain("lodash");

    const store = openStore(":memory:");
    persistLearned(store, r.decisions, r.rules);
    expect(store.listDecisions().length).toBe(r.decisions.length);
    expect(store.listRules().length).toBe(r.rules.length);
    expect(JSON.stringify(store.listDecisions())).not.toContain("add a date formatting helper");
    store.close();
  });

  it("empty includedRepos ingests nothing", async () => {
    t = tempHome();
    const repo = makeRepo(t.home, "r");
    seed(repo, "p1", "s1");
    const audit = createAuditLog({ path: t.env.auditPath });
    const detection = await detect(t.env);
    const calls: string[] = [];
    const r = await scan({ env: t.env, audit, detection, includedRepos: [], llm: mockLlm(calls) });
    expect(r.decisions).toEqual([]);
    expect(r.rulesSkippedReason).toBe("no_decisions");
    expect(calls).toHaveLength(0);
  });

  it("without an LLM it keeps decisions, learns no rules, and sends nothing", async () => {
    t = tempHome();
    const repo = makeRepo(t.home, "r");
    seed(repo, "p1", "s1");
    const audit = createAuditLog({ path: t.env.auditPath });
    const detection = await detect(t.env);
    const r = await scan({ env: t.env, audit, detection, includedRepos: [repo] });
    expect(r.decisions.length).toBeGreaterThan(0);
    expect(r.rules).toEqual([]);
    expect(r.rulesSkippedReason).toBe("no_llm");
    expect(audit.read().some((e) => e.kind === "model_call")).toBe(false);
  });

  it("respects .intentignore failing closed", async () => {
    t = tempHome();
    const repo = makeRepo(t.home, "r");
    seed(repo, "p1", "s1");
    mkdirSync(t.env.personifyDir, { recursive: true });
    writeFileSync(t.env.intentIgnorePath, "x".repeat(70 * 1024)); // oversized → load error → ignore all
    const audit = createAuditLog({ path: t.env.auditPath });
    const detection = await detect(t.env);
    const r = await scan({ env: t.env, audit, detection, includedRepos: [repo] });
    expect(r.stats.transcriptsRead).toBe(0);
  });

  it("scrubDecision re-redacts free text", () => {
    const d = scrubDecision({
      id: "1", userId: "local", timestamp: "2026-01-01T00:00:00Z", source: "history", type: "scope",
      context: { stack: [], phase: "unknown" }, options: ["use sk-abcdefghijklmnop1234"], proposed: "email me@example.com",
      chosen: "ok", outcome: { status: "kept" },
    });
    expect(JSON.stringify(d)).not.toContain("sk-abcdefghijklmnop1234");
    expect(JSON.stringify(d)).not.toContain("me@example.com");
  });
});
