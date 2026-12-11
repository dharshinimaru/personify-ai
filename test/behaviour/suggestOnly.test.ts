import { afterEach, describe, expect, it } from "vitest";
import { configureEngine } from "../../src/engine/index.js";
import { behaviourKey } from "../../src/engine/behaviour/keys.js";
import { setAutoOn, setSuggest } from "../../src/v3/autonomy.js";
import { rule } from "../helpers/engineFixtures.js";
import { objector, ran, rig, stop, type Rig } from "./helpers.js";

afterEach(() => configureEngine(undefined));

const done = (r: Rig) => r.records().filter((x) => x.behaviour === "done");

async function worked(): Promise<Rig> {
  const r = rig({ llm: objector(0.97, ["t", "g"]) });
  r.store.upsertRule(rule("t", { text: "Run the tests and make sure they pass", decisionType: "scope" }));
  r.store.upsertRule(rule("g", { text: "Keep generated files out of src/", decisionType: "file_placement" }));
  await r.send("UserPromptSubmit", { prompt: "Fix the date parser" });
  await r.send("PreToolUse", ran);
  return r;
}

describe("suggests only never answers, blocks or sends back", () => {
  it("done check: a note to you instead of sending the work back", async () => {
    const r = await worked();
    setSuggest(r.store, "done_ness", true);
    const out = await r.send("Stop", stop("All done."));
    expect(out).not.toHaveProperty("decision");
    expect(out!.systemMessage).toContain("this may not be finished");
    expect(out!.systemMessage).toContain("Sam's rule:");
    // Shaped by the note, so not scored as a guess.
    expect(done(r)[0]).toMatchObject({ live: true });
    expect(done(r)[0]!.auto).toBeUndefined();
  });

  it("a caught change: one line for the agent, the change goes through", async () => {
    const r = await worked();
    setSuggest(r.store, behaviourKey("objection", "file_placement"), true);
    const out = await r.send("PreToolUse", { tool_name: "Write", tool_input: { file_path: "/work/app/src/generated/types.ts", content: "x" } });
    expect(out!.hookSpecificOutput.permissionDecision).toBeUndefined();
    const said = out!.hookSpecificOutput.additionalContext as string;
    expect(said).toContain("Keep generated files out of src/");
    expect(said).not.toContain("\n");
  });

  it("says nothing with auto-on off", async () => {
    const r = await worked();
    setSuggest(r.store, "done_ness", true);
    setAutoOn(r.store, false);
    expect(await r.send("Stop", stop("All done."))).toBeNull();
  });

  it("a kind only suggesting does not turn on its stored mode", async () => {
    const r = await worked();
    setSuggest(r.store, "done_ness", true);
    await r.send("Stop", stop("All done."));
    expect(r.store.listBehaviourModes().filter((m) => m.mode === "auto")).toEqual([]);
  });
});
