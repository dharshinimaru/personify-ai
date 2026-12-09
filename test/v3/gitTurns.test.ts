import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleEvent } from "../../src/daemon/server.js";
import { openStore, type Store } from "../../src/daemon/store.js";
import { configureEngine, flushShadow, handle } from "../../src/engine/index.js";
import type { Episode, SessionHistory } from "../../src/ingest/episodes.js";
import { addGitChanges, changedSince, snapshot } from "../../src/ingest/gitTurns.js";
import { episodeChange } from "../../src/ingest/workLabels.js";
import { callsOf } from "../../src/v3/log.js";

let dir: string;
let store: Store;

const git = (args: string[], date?: string): void =>
  void execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { stdio: "ignore", env: { ...process.env, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) } });
const write = (name: string, text: string): void => writeFileSync(join(dir, name), text);
const commit = (name: string, date?: string): void => (write(name, `${name} ${date}\n`), git(["add", name]), git(["commit", "-m", name], date));

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pfy-git-")));
  git(["init", "-q"]);
  commit("base.ts", "2026-01-01T00:00:00Z");
  store = openStore(":memory:");
  store.saveSettings({ userId: "local", confidenceThreshold: 0.9, preferAskOverGuess: true, redLines: [], escalation: { desktop: false }, shareAnonymousDecisions: false, includedRepos: [dir] });
  configureEngine({ store, name: "Sam", deadlineMs: 200 });
});
afterEach(async () => {
  await flushShadow();
  rmSync(dir, { recursive: true, force: true });
});

describe("changes read from git", () => {
  it("counts what was committed or left uncommitted since the prompt, not what was already there", () => {
    write("mine.ts", "my own unfinished work\n");
    const before = snapshot(dir, new Date().toISOString())!;
    expect(changedSince(dir, before)).toEqual([]);
    git(["add", "mine.ts"]);
    git(["commit", "-m", "commit what was there"]);
    expect(changedSince(dir, before)).toEqual([]);
    commit("committed.ts");
    write("base.ts", "rewritten by the shell\n");
    write("new.ts", "left uncommitted\n");
    expect(changedSince(dir, before).map((f) => [f.path, f.created]).sort()).toEqual([["base.ts", false], ["committed.ts", true], ["new.ts", true]]);
  });

  it("leaves out a commit made just before the prompt, in the same second", () => {
    commit("just-before.ts");
    expect(changedSince(dir, snapshot(dir, new Date().toISOString())!)).toEqual([]);
  });

  it("credits a past turn with the commits its own commit commands made", () => {
    commit("shell.ts", "2026-02-01T10:00:30Z");
    commit("someone-else.ts", "2026-02-01T11:00:30Z");
    commit("earlier-edit.ts", "2026-02-01T12:00:30Z");
    const turn = (hour: number, ...actions: [string, Record<string, unknown>][]): Episode => ({ sessionId: "s", repo: "r", cwd: dir, start: `2026-02-01T${hour}:00:00Z`, ran: Object.fromEntries(actions.map((_, i) => [`${hour}-${i}`, { from: `2026-02-01T${hour}:00:00Z`, to: `2026-02-01T${hour}:01:00Z` }])), goal: "", redirections: [], asks: [], finalText: "", actions: actions.map(([name, input], i) => ({ id: `${hour}-${i}`, name, input })) });
    const turns = [
      turn(10, ["Bash", { command: "sed -i '' s/a/b/ shell.ts && git commit -am x" }]),
      turn(11, ["Bash", { command: "git status" }]),
      turn(12, ["Edit", { file_path: join(dir, "earlier-edit.ts"), new_string: "x" }]),
    ];
    const later = { ...turn(12, ["Bash", { command: "git commit -am 'save it'" }]), start: "2026-02-01T12:00:10Z" };
    addGitChanges([{ sessionId: "s", repo: "r", episodes: [...turns, later], userTimes: [], modes: [], userEditedAfterAgent: 0 } as SessionHistory]);
    expect(turns.map((e) => episodeChange(e)?.files)).toEqual([["shell.ts"], undefined, ["earlier-edit.ts"]]);
    expect(episodeChange(later)).toBeUndefined();
  });

  it("runs pre-review after a turn that only changed files through the shell", async () => {
    const send = (nativeEvent: string, payload: Record<string, unknown>) =>
      handleEvent({ agent: "claude_code", nativeEvent, payload: { ...payload, session_id: "g1", cwd: dir, hook_event_name: nativeEvent } }, store, { engine: handle, optOutDir: dir });
    const tool = { tool_name: "Bash", tool_input: { command: "python3 gen.py" }, tool_use_id: "t1" };
    await send("UserPromptSubmit", { prompt: "Generate the table" });
    await send("PreToolUse", tool);
    write("table.ts", "export const table = [];\n");
    await send("PostToolUse", { ...tool, tool_response: {} });
    await send("Stop", {});
    const pre = callsOf(store, "g1").filter((c) => c.outcome === "pre_review");
    expect(pre).toHaveLength(1);
    expect(pre[0]!.features).toMatchObject({ files: 1, uncommitted: 1 });
  });
});
