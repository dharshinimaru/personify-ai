/**
 * Replays payloads captured from a real `claude -p` run (Claude Code 2.1.318, scratch folder,
 * sanitized) through the normalizer and the daemon. Guards against drift between what the
 * normalizer expects and what Claude Code actually sends.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeClaudeCode } from "../src/daemon/normalize/claudeCode.js";
import { handleEvent } from "../src/daemon/server.js";
import { openStore } from "../src/daemon/store.js";
import type { EngineHandle } from "../src/daemon/engine.js";

const DIR = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "claude_code_live");
const load = (name: string) => JSON.parse(readFileSync(join(DIR, `${name}.json`), "utf8")) as Record<string, unknown>;
const native = (name: string) => name.split(".")[0]!;
const names = readdirSync(DIR).map((f) => f.replace(/\.json$/, ""));

/** Native events the normalizer deliberately does not turn into AgentEvents. */
const KNOWN_UNMAPPED = new Set<string>();

describe("real Claude Code payloads", () => {
  it("has a fixture for every event seen live", () => {
    expect(names.sort()).toEqual([
      "PermissionRequest",
      "PostToolUse",
      "PostToolUseFailure",
      "PreToolUse.Bash",
      "PreToolUse.Write",
      "SessionEnd",
      "SessionStart",
      "Stop",
      "UserPromptSubmit",
    ]);
  });

  it("every payload carries the base fields the normalizer needs", () => {
    for (const n of names) {
      const p = load(n);
      expect(typeof p.session_id, n).toBe("string");
      expect(typeof p.cwd, n).toBe("string");
      expect(p.hook_event_name, n).toBe(native(n));
    }
  });

  it.each(names.filter((n) => !KNOWN_UNMAPPED.has(native(n))))("normalizes %s", (n) => {
    const ev = normalizeClaudeCode(native(n), load(n));
    expect(ev, n).not.toBeNull();
    expect(ev!.sessionId).toBe("00000000-0000-4000-8000-000000000000");
    expect(ev!.repo).toBe("personify-scratch");
    expect(ev!.transcriptPath).toContain(".jsonl");
  });

  it("PostToolUseFailure maps to post_tool with toolFailed and interrupted flags only", () => {
    const ev = normalizeClaudeCode("PostToolUseFailure", load("PostToolUseFailure"))!;
    expect(ev.kind).toBe("post_tool");
    expect(ev.toolFailed).toBe(true);
    expect(ev.interrupted).toBe(false);
    expect(ev.tool?.name).toBe("Bash");
    expect(JSON.stringify(ev)).not.toContain("<redacted error>");
  });

  it("is_interrupt:true sets interrupted; missing/non-boolean does not", () => {
    const base = load("PostToolUseFailure");
    expect(normalizeClaudeCode("PostToolUseFailure", { ...base, is_interrupt: true })!.interrupted).toBe(true);
    expect(normalizeClaudeCode("PostToolUseFailure", { ...base, is_interrupt: "yes" })!.interrupted).toBe(false);
    const { is_interrupt: _drop, ...noFlag } = base;
    expect(normalizeClaudeCode("PostToolUseFailure", noFlag)!.interrupted).toBe(false);
  });

  it("a successful PostToolUse carries neither flag", () => {
    const ev = normalizeClaudeCode("PostToolUse", load("PostToolUse"))!;
    expect(ev).not.toHaveProperty("toolFailed");
    expect(ev).not.toHaveProperty("interrupted");
  });

  it("a PostToolUseFailure without tool_name is still rejected", () => {
    const { tool_name: _t, ...rest } = load("PostToolUseFailure");
    expect(normalizeClaudeCode("PostToolUseFailure", rest)).toBeNull();
  });

  it("flags survive storage and reach the engine; the error text does not", async () => {
    const store = openStore(":memory:");
    const seen: unknown[] = [];
    const engine: EngineHandle = async (e, raw) => {
      seen.push([e, raw]);
      return { action: "allow" };
    };
    await handleEvent({ agent: "claude_code", nativeEvent: "PostToolUseFailure", payload: { ...load("PostToolUseFailure"), is_interrupt: true } }, store, { engine });
    const [stored] = store.listEventsBySession("00000000-0000-4000-8000-000000000000");
    expect(stored).toMatchObject({ kind: "post_tool", toolFailed: true, interrupted: true });
    expect(JSON.stringify(stored)).not.toContain("redacted error");
    expect(seen).toHaveLength(1);
    store.close();
  });

  it("never stores prompt text, assistant text, tool output, or file content", () => {
    const store = openStore(":memory:");
    return (async () => {
      for (const n of names) await handleEvent({ agent: "claude_code", nativeEvent: native(n), payload: load(n) }, store);
      const rows = store.listEventsBySession("00000000-0000-4000-8000-000000000000");
      const blob = JSON.stringify(rows);
      expect(rows.length).toBe(names.filter((n) => !KNOWN_UNMAPPED.has(native(n))).length);
      for (const secret of ["<redacted prompt>", "<redacted message>", "<redacted>", "<redacted error>", '"content":"hi"']) {
        expect(blob).not.toContain(secret);
      }
      const write = rows.find((r) => r.tool?.name === "Write" && r.kind === "pre_tool");
      expect(write?.tool?.input).toMatchObject({ content_len: 2 });
      const prompt = rows.find((r) => r.kind === "prompt_submit");
      expect(prompt?.promptSummary).toBe(`prompt (${"<redacted prompt>".length} chars)`);
      store.close();
    })();
  });

  it("the engine still receives the full raw payload, including fields the normalizer drops", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const engine: EngineHandle = async (_e, raw) => {
      seen.push(raw as Record<string, unknown>);
      return { action: "allow" };
    };
    await handleEvent({ agent: "claude_code", nativeEvent: "Stop", payload: load("Stop") }, undefined, { engine });
    expect(seen[0]).toHaveProperty("last_assistant_message");
    expect(seen[0]).toHaveProperty("stop_hook_active", false);
  });

  it("every real payload yields exit 0 with no output when the engine allows", async () => {
    for (const n of names) {
      const res = await handleEvent({ agent: "claude_code", nativeEvent: native(n), payload: load(n) });
      expect(res, n).toEqual({ exitCode: 0 });
    }
  });
});
