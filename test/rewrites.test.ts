import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { configureEngine } from "../src/engine/index.js";
import { finalizeRules, rewriteRules } from "../src/engine/rules.js";
import { grantsPermission, isBadRuleText } from "../src/engine/rules.js";
import { parseTranscriptText } from "../src/ingest/claudeTranscripts.js";
import { extractDecisions } from "../src/ingest/decisions.js";
import { sessionsFromTranscript } from "../src/ingest/episodes.js";
import { isPermissionDecision } from "../src/daemon/actionPrior.js";
import type { LlmClient } from "../src/engine/llm.js";
import { objectionGroup } from "../src/engine/groups.js";
import { rig } from "./behaviour/helpers.js";
import { tempHome } from "./cli/helpers.js";

const CWD = "/work/app";
let n = 0;
const line = (type: string, extra: Record<string, unknown>): string =>
  JSON.stringify({ type, sessionId: "s", uuid: `u${++n}`, timestamp: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(), cwd: CWD, ...extra });
const human = (text: string) => line("user", { message: { role: "user", content: text } });
const edit = (file: string) => line("assistant", { message: { role: "assistant", content: [{ type: "tool_use", id: `t${n}`, name: "Edit", input: { file_path: `${CWD}/${file}`, old_string: "SECRET_OLD", new_string: "SECRET_NEW" } }] } });
const userEdit = (file: string) => line("attachment", { attachment: { type: "edited_text_file", filename: `${CWD}/${file}`, snippet: "SECRET_SNIPPET" } });

const transcript = [human("add pagination"), ...["orders", "signup", "health"].flatMap((f) => [edit(`src/api/${f}.ts`), userEdit(`src/api/${f}.ts`), human("continue")]), edit("src/price.ts"), userEdit("src/price.ts"), userEdit("src/price.ts"), userEdit("README.md")].join("\n");

const bash = (command: string) => line("assistant", { message: { role: "assistant", content: [{ type: "tool_use", id: `t${n}`, name: "Bash", input: { command } }] } });

describe("file changes the agent made itself", () => {
  const theirs = (lines: string[]) => parseTranscriptText(lines.join("\n")).filter((t) => t.userEdited !== undefined).length;

  it("are not the user's edits when a command did it", () => {
    // the note follows a command
    expect(theirs([human("go"), edit("a.ts"), bash("npm run format"), userEdit("a.ts")])).toBe(0);
    // a command since the edit names the file, even a turn earlier
    expect(theirs([human("go"), edit("src/a.ts"), bash("sed -i '' s/x/y/ src/a.ts"), edit("b.ts"), human("next"), userEdit("src/a.ts")])).toBe(0);
    expect(sessionsFromTranscript([human("go"), edit("a.ts"), bash("npm run format"), userEdit("a.ts")].join("\n"))[0]!.userEditedAfterAgent).toBe(0);
  });

  it("still count when no command can explain them", () => {
    expect(theirs([human("go"), edit("a.ts"), bash("npm test"), human("next"), userEdit("a.ts")])).toBe(1);
    // an earlier command naming the file, before the agent's latest edit of it, explains nothing
    expect(theirs([human("go"), edit("a.ts"), bash("cat a.ts"), edit("a.ts"), userEdit("a.ts")])).toBe(1);
  });
});

describe("the user's own edits", () => {
  const ds = extractDecisions(parseTranscriptText(transcript));
  const rewrites = ds.filter((d) => d.signal === "edit");

  it("labels each as a correction of the agent's edit: path only, once per agent edit", () => {
    expect(rewrites.map((d) => d.proposed)).toEqual(["Edit: src/api/orders.ts", "Edit: src/api/signup.ts", "Edit: src/api/health.ts", "Edit: src/price.ts"]);
    expect(JSON.stringify(ds)).not.toContain("SECRET");
    expect(rewrites.every((d) => objectionGroup(d) === "action")).toBe(true);
    expect(rewrites.some(isPermissionDecision)).toBe(false); // not an answer to a permission prompt
    expect(sessionsFromTranscript(transcript)[0]!.episodes.map((e) => e.rewritten?.length ?? 0)).toEqual([1, 1, 1, 1]);
  });

  it("proposes a rule only when the same kind of rewrite repeats 3 times", () => {
    const rules = finalizeRules(rewriteRules(ds));
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ timesSeen: 3, decisionType: "scope", scope: { kind: "repo", repo: "app" } });
    expect(rules[0]!.text).toContain("src/api/*.ts");
    expect(isBadRuleText(rules[0]!.text, "scope") || grantsPermission(rules[0]!.text)).toBe(false);
    expect(rewriteRules(rewrites.slice(0, 2))).toEqual([]);
  });
});

describe("rejected-work check", () => {
  let t: ReturnType<typeof tempHome> | undefined;
  afterEach(() => {
    configureEngine(undefined);
    t?.cleanup();
  });

  it("is told how often you rewrote that file, and a live rewrite counts as a rejection", async () => {
    t = tempHome();
    const prompts: string[] = [];
    const llm: LlmClient = { complete: async (a) => (prompts.push(a.user), '{"p_object":0.1}') };
    const repo = join(t.home, "app");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src/x.ts"), "one");
    const r = rig({ llm });
    r.store.saveSettings({ ...r.store.getSettings()!, includedRepos: [repo] });
    for (const i of [1, 2, 3, 4]) {
      r.store.upsertDecision({ id: `w${i}`, userId: "local", timestamp: `2026-01-0${i}T00:00:00Z`, source: "history", type: "scope", context: { repo: "app", stack: [], phase: "unknown" }, options: [], proposed: "Edit: src/x.ts", chosen: "rewritten", signal: "edit", outcome: { status: "reverted" } });
    }
    const edit = { cwd: repo, tool_name: "Edit", tool_input: { file_path: join(repo, "src/x.ts"), old_string: "a", new_string: "b" } };
    await r.send("PreToolUse", edit);
    expect(prompts[0]).toContain("History: the user rewrote the agent's edits to src/x.ts 4 times");
    await r.send("PostToolUse", { ...edit, tool_response: {} });
    await r.send("Stop", { cwd: repo, last_assistant_message: "Done.", stop_hook_active: false });
    writeFileSync(join(repo, "src/x.ts"), "changed by hand");
    await r.send("UserPromptSubmit", { cwd: repo, prompt: "thanks, next one" });
    expect(r.records().find((x) => x.behaviour === "objection")!.outcome).toBe("accepted");
  });
});
