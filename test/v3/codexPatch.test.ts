import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parsePatch } from "../../src/daemon/normalize/applyPatch.js";
import { handleEvent } from "../../src/daemon/server.js";
import { openStore, type Store } from "../../src/daemon/store.js";
import { activitySince } from "../../src/engine/activity.js";
import { turnChange } from "../../src/engine/behaviour/workLive.js";
import { configureEngine, flushShadow, handle } from "../../src/engine/index.js";
import { callsOf } from "../../src/v3/log.js";

const fixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(new URL(`../fixtures/codex/${name}.json`, import.meta.url), "utf8")) as Record<string, unknown>;

let dir: string;
let cwd: string;
let store: Store;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pfy-codex-")));
  cwd = join(dir, "app");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  store = openStore(":memory:");
  store.saveSettings({ userId: "local", confidenceThreshold: 0.9, preferAskOverGuess: true, redLines: [], escalation: { desktop: false }, shareAnonymousDecisions: false, includedRepos: [cwd] });
  configureEngine({ store, name: "Sam", deadlineMs: 200 });
});
afterEach(async () => {
  await flushShadow();
  rmSync(dir, { recursive: true, force: true });
});

const send = async (nativeEvent: string, payload: Record<string, unknown>): Promise<string> =>
  (await handleEvent({ agent: "codex", nativeEvent, payload: { ...payload, session_id: "codex-1", cwd, hook_event_name: nativeEvent } }, store, { engine: handle, optOutDir: dir })).stdout ?? "";

describe("Codex apply_patch", () => {
  it("reads Add, Update and Delete headers into paths and line counts", () => {
    const patch = (fixture("PreToolUse.apply_patch").tool_input as { command: string }).command;
    expect(parsePatch(patch).map((f) => [f.op, f.path, f.added, f.removed])).toEqual([
      ["Add", "src/helpers/format.ts", 2, 0],
      ["Update", "src/app.ts", 2, 1],
      ["Delete", "src/old.ts", 0, 0],
    ]);
    expect(parsePatch("*** Begin Patch\n*** Update File: a.ts\n*** Move to: b.ts\n*** End Patch")).toMatchObject([{ path: "b.ts", from: "a.ts" }]);
    expect(parsePatch("not a patch")).toEqual([]);
  });

  it("counts the files as changed, and runs pre-review at the end of the turn", async () => {
    await send("UserPromptSubmit", { prompt: "Add a formatter" });
    await send("PreToolUse", fixture("PreToolUse.apply_patch"));
    await send("PostToolUse", fixture("PostToolUse.apply_patch"));
    const events = store.listEventsBySession("codex-1");
    expect(turnChange(events, cwd)!.change).toMatchObject({ files: ["src/helpers/format.ts", "src/app.ts", "src/old.ts"], created: 1 });
    expect(activitySince(events).editedPaths).toContain(join(cwd, "src/app.ts"));
    await send("Stop", {});
    const pre = callsOf(store, "codex-1").filter((c) => c.outcome === "pre_review");
    expect(pre).toHaveLength(1);
    expect(pre[0]!.features).toMatchObject({ files: 3, todo: 1, noRun: 1, uncommitted: 1 });
    expect(JSON.stringify([events, pre])).not.toContain("hiddenFormula");
  });
});
