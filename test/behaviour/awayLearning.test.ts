/** Against the real learning client: what away mode holds is never learned as your answer. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { setAwayMode } from "../../src/daemon/away.js";
import { readRecords } from "../../src/daemon/autoAnswer.js";
import { Dogfood, type DogfoodClient } from "../../src/daemon/dogfood.js";
import { handleEvent } from "../../src/daemon/server.js";
import { openStore } from "../../src/daemon/store.js";
import type { DecideResponse } from "../../src/shared/decision.js";

const client: DogfoodClient = {
  async decide(req): Promise<DecideResponse> {
    return { decision_id: "d", answers: { approve: { value: 0.5 } }, action: "ask", threshold: 0.9, why: "", latency_ms: 1, engine_version: "t", shadow: !!req.shadow };
  },
  async reportOutcome() {
    return { ok: true, outcome_id: "o", applied: true };
  },
};

const command = { tool_name: "Bash", tool_input: { command: "git status" } };

async function run(away: boolean, auto: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "pv-away-"));
  const store = openStore(":memory:");
  const dogfood = new Dogfood({ client, user: "u", agent: "a", permissionLog: { dir }, permissionsOnly: true });
  if (auto) store.upsertAutonomy({ decisionType: "ask_or_proceed", mode: "auto", sampleSize: 0 });
  if (away) {
    setAwayMode(store, true);
    store.setKv("last_user_ts", new Date(Date.now() - 3_600_000).toISOString());
  }
  const send = (nativeEvent: string, extra: Record<string, unknown> = {}) =>
    handleEvent({ agent: "claude_code", nativeEvent, payload: { session_id: "s", cwd: "/work/app", permission_mode: "default", ...extra } }, store, { dogfood, optOutDir: dir });
  const out = await send("PermissionRequest", command);
  if (!away) await send("PostToolUse", { ...command, tool_response: {} });
  await send("Stop", { stop_hook_active: false, last_assistant_message: "Done." });
  await dogfood.idle();
  const records = readRecords(dir);
  store.close();
  rmSync(dir, { recursive: true, force: true });
  return { out, records };
}

describe("away mode and learning", () => {
  for (const auto of [false, true]) {
    it(`a held prompt leaves no label (type ${auto ? "on auto, not confident" : "in shadow"})`, async () => {
      const r = await run(true, auto);
      expect(r.out.stdout).toContain('"behavior":"deny"');
      expect(r.records).toEqual([]);
    });

    it(`an answered prompt is labelled once, with its repo (type ${auto ? "on auto" : "in shadow"})`, async () => {
      const r = await run(false, auto);
      expect(r.records).toEqual([expect.objectContaining({ outcome: "accepted", repo: "app" })]);
    });
  }
});
