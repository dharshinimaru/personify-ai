import { afterEach, describe, expect, it } from "vitest";
import { configureEngine } from "../../src/engine/index.js";
import { objectionCategory } from "../../src/engine/behaviour/objection.js";
import type { LlmClient } from "../../src/engine/llm.js";
import { rule } from "../helpers/engineFixtures.js";
import { hanging, objector, rig, type Rig } from "./helpers.js";

afterEach(() => configureEngine(undefined));

const write = (path: string) => ({ tool_name: "Write", tool_input: { file_path: `/work/app/${path}`, content: "BODY-TEXT" } });
const GENERATED = write("src/generated/types.ts");

function setup(llm: LlmClient = objector(0.97, ["g"])): Rig {
  const r = rig({ llm });
  r.store.upsertRule(rule("g", { text: "Keep generated files out of src/: write them to scripts/", decisionType: "file_placement" }));
  return r;
}
const caught = (r: Rig) => r.records().filter((x) => x.behaviour === "objection");

describe("catching work you'd reject", () => {
  it("types each change", () => {
    expect(objectionCategory("Bash", { command: "npm install zod" })).toBe("library_choice");
    expect(objectionCategory("Edit", { file_path: "package.json" })).toBe("library_choice");
    expect(objectionCategory("Write", { file_path: "src/a.ts" })).toBe("file_placement");
    expect(objectionCategory("Bash", { command: "mv a.ts lib/a.ts" })).toBe("file_placement");
    expect(objectionCategory("Edit", { file_path: "src/a.ts" })).toBe("scope");
  });

  it("in shadow, logs a typed guess with the repo-relative path and denies nothing", async () => {
    const r = setup();
    expect(await r.send("PreToolUse", GENERATED)).toBeNull();
    expect(caught(r)).toMatchObject([{ category: "file_placement", what: "Write: src/generated/types.ts", p: 0.97, outcome: "pending" }]);
    expect(JSON.stringify(caught(r))).not.toContain("BODY-TEXT");
  });

  it("on auto, denies with the user's rule, once per action", async () => {
    const r = setup();
    r.on("objection:file_placement");
    const out = await r.send("PreToolUse", GENERATED);
    expect(out!.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out!.hookSpecificOutput.permissionDecisionReason).toContain("Keep generated files out of src/");
    expect(await r.send("PreToolUse", GENERATED)).toBeNull(); // the agent insisted: the user decides
  });

  it.each([
    ["no matching rule", objector(0.99)],
    ["below the threshold", objector(0.5, ["g"])],
    ["a model that hangs", hanging],
  ])("allows with %s", async (_why, llm) => {
    const r = setup(llm);
    r.on("objection:file_placement");
    expect(await r.send("PreToolUse", GENERATED)).toBeNull();
  });

  it("skips reads, red lines and destructive commands, even when on", async () => {
    const r = rig({ llm: objector(0.99, ["g"]) }, [{ kind: "action", action: "add_dependency" }]);
    r.store.upsertRule(rule("g", { decisionType: "library_choice" }));
    r.on("objection:library_choice");
    for (const command of ["git status", "rm -rf build"]) {
      expect(await r.send("PreToolUse", { tool_name: "Bash", tool_input: { command } })).toBeNull();
    }
    // A red line is held for the user (v3: "hold, always"), never answered or denied by the objection check.
    const held = await r.send("PreToolUse", { tool_name: "Bash", tool_input: { command: "npm install zod" } });
    expect(held!.hookSpecificOutput.permissionDecision).toBe("ask");
    expect(held!.hookSpecificOutput.permissionDecisionReason).toContain("Personify: held \"npm install zod\": it's one of Sam's red lines.");
    expect(caught(r)).toEqual([]);
  });

  it("labels the change the user complains about, else the last one", async () => {
    const r = setup();
    await r.send("PreToolUse", write("a.ts"));
    await r.send("PreToolUse", write("b.ts"));
    await r.send("UserPromptSubmit", { prompt: "no, a.ts is in the wrong place" });
    expect(caught(r).map((x) => x.outcome)).toEqual(["accepted", "noise"]);

    await r.send("PreToolUse", write("c.ts"));
    await r.send("UserPromptSubmit", { prompt: "nice, now update the readme" });
    expect(caught(r)[2]!.outcome).toBe("rejected");
  });

  it("counts an interrupt as an objection", async () => {
    const r = setup();
    await r.send("PreToolUse", GENERATED);
    await r.send("PostToolUseFailure", { ...GENERATED, is_interrupt: true });
    expect(caught(r)[0]!.outcome).toBe("accepted");
  });
});
