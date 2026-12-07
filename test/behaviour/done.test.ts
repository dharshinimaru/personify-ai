import { afterEach, describe, expect, it } from "vitest";
import { configureEngine, type EngineDeps } from "../../src/engine/index.js";
import { behaviourMode } from "../../src/engine/behaviour/ledger.js";
import { formatClaudeCode } from "../../src/daemon/format/claudeCode.js";
import { rule } from "../helpers/engineFixtures.js";
import { broken, hanging, objector, ran, rig, stop, type Rig } from "./helpers.js";

afterEach(() => configureEngine(undefined));

/** A turn that ran a command (so there is a result to judge) and has one rule to point at. */
async function worked(deps: Partial<EngineDeps> = { llm: objector(0.97, ["t"]) }): Promise<Rig> {
  const r = rig(deps);
  r.store.upsertRule(rule("t", { text: "Run the tests and make sure they pass", decisionType: "scope" }));
  await r.send("UserPromptSubmit", { prompt: "Fix the date parser" });
  await r.send("PreToolUse", ran);
  return r;
}
const done = (r: Rig) => r.records().filter((x) => x.behaviour === "done");

describe("done check", () => {
  it("in shadow, logs a calibrated guess and blocks nothing", async () => {
    const r = await worked();
    expect(await r.send("Stop", stop("All done."))).toBeNull();
    expect(done(r)).toMatchObject([{ category: "done_ness", outcome: "pending", raw: 0.97, p: 0.97, live: false }]);
    expect(done(r)[0]!.auto).toBeUndefined();
  });

  it("labels the guess from the next message", async () => {
    const r = await worked();
    await r.send("Stop", stop("All done."));
    await r.send("UserPromptSubmit", { prompt: "that's not working, the tests fail" });
    expect(done(r)[0]!.outcome).toBe("accepted"); // objecting means a block would have been right

    await r.send("PreToolUse", ran);
    await r.send("Stop", stop("Fixed."));
    await r.send("UserPromptSubmit", { prompt: "great, now add a changelog entry" });
    expect(done(r)[1]!.outcome).toBe("rejected");
  });

  it("on auto, blocks once with the user's own rule and never twice in a row", async () => {
    const r = await worked();
    r.on("done_ness");
    const out = await r.send("Stop", stop("All done."));
    expect(out).toMatchObject({ decision: "block" });
    expect(out!.reason).toContain("Sam would likely say this isn't done");
    expect(out!.reason).toContain("Run the tests and make sure they pass");
    expect(done(r)[0]).toMatchObject({ auto: true, live: true });

    expect(await r.send("Stop", stop("Tests pass now.", { stop_hook_active: true }))).toBeNull();
    // Same turn, even if the agent drops the flag.
    expect(await r.send("Stop", stop("Really done."))).toBeNull();
  });

  it("goes back to shadow when the user reverses the block", async () => {
    const r = await worked();
    r.on("done_ness");
    await r.send("Stop", stop("All done."));
    await r.send("UserPromptSubmit", { prompt: "why did you keep going? undo that" });
    expect(done(r)[0]!.outcome).toBe("undone");
    expect(behaviourMode(r.store, "done_ness")).toBe("shadow");
  });

  it("allows below the threshold", async () => {
    const r = await worked({ llm: objector(0.6, ["t"]) });
    r.on("done_ness");
    expect(await r.send("Stop", stop("All done."))).toBeNull();
  });

  it("allows when there is no rule to point at", async () => {
    const r = rig({ llm: objector(0.99) });
    r.on("done_ness");
    await r.send("PreToolUse", ran);
    expect(await r.send("Stop", stop("All done."))).toBeNull();
  });

  it("fails open when the model errors, hangs or is missing", async () => {
    for (const deps of [{ llm: broken }, { llm: hanging }, {}]) {
      const r = await worked(deps);
      r.on("done_ness");
      expect(await r.send("Stop", stop("All done."))).toBeNull();
      configureEngine(undefined);
    }
  });

  it("leaves question stops alone", async () => {
    const r = await worked();
    r.on("done_ness");
    expect(await r.send("Stop", stop("I fixed the parser. Which date format do you want?"))).toBeNull();
    expect(done(r)).toEqual([]);
  });

  it("never acts on another agent", async () => {
    const r = await worked();
    r.on("done_ness");
    expect(await r.send("stop", { conversation_id: "s1", status: "completed" }, "cursor")).toBeNull();
  });

  it("does not judge a turn that did nothing", async () => {
    const r = rig({ llm: objector(0.99) });
    await r.send("UserPromptSubmit", { prompt: "what does this repo do" });
    await r.send("Stop", stop("It parses dates."));
    expect(done(r)).toEqual([]);
  });

  it("formats a Stop deny as a block", () => {
    expect(JSON.parse(formatClaudeCode("Stop", { action: "deny", reason: "why" }).stdout!)).toEqual({ decision: "block", reason: "why" });
    expect(formatClaudeCode("Stop", { action: "deny", reason: "why" }, { stopHookActive: true }).stdout).toBeUndefined();
  });
});
