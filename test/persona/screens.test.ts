/** The new cards and prompts, as they appear. */
import { afterEach, describe, expect, it } from "vitest";
import { scriptedPrompter } from "../../src/cli/io.js";
import { openStore, type Store } from "../../src/daemon/store.js";
import { askPendingWhy, setPending } from "../../src/persona/reason.js";
import { reviewSession, teachSession } from "../../src/ui/review.js";
import type { V3Record } from "../../src/v3/record.js";
import { tempHome } from "../cli/helpers.js";

let t: ReturnType<typeof tempHome>;
let store: Store;
afterEach(() => {
  store?.close();
  t?.cleanup();
});

const NOW = new Date(2026, 5, 10, 12, 0);
const rec = (id: string, over: Partial<V3Record> = {}): V3Record => ({
  id,
  kind: "dependency",
  repo: "app",
  sessionId: "s1",
  ts: new Date(NOW.getTime() - 60_000).toISOString(),
  context: "ran: npm install left-pad",
  features: {},
  options: ["proceed", "check"],
  source: "live",
  weight: 2,
  outcome: "ask",
  event: "pre_tool",
  worth: true,
  pCheck: 0.6,
  confidence: 0.6,
  unsure: true,
  ...over,
});
const open = (): void => {
  t = tempHome();
  store = openStore(t.env.dbPath);
};

describe("new cards", () => {
  it("review: it depends, and why", async () => {
    open();
    store.upsertV3(rec("r1"));
    store.upsertV3(rec("r2", { context: "ran: npm install chalk" }));
    const io = scriptedPrompter(["d", "if it's a prototype", "n", "2", "we ship this to customers"]);
    await reviewSession(store, io, { now: NOW, dir: t.env.personifyDir });
    expect(io.out.join("\n")).toMatchInlineSnapshot(`
      "2 to check (y = right · n = wrong · d = it depends · s = skip · q = quit)

      1/2  Claude Code · app · 11:59 · #1
           It asked you first: not sure what you'd want (dependencies)
           The agent: npm install left-pad.
           Was it right? y/n/d/s  
           On what? (e.g. "whether tests exist", "if it's a prototype") 
           Saved: it depends.

      2/2  Claude Code · app · 11:59 · #2
           It asked you first: not sure what you'd want (dependencies)
           The agent: npm install chalk.
           Was it right? y/n/d/s  
           What would you have wanted?  1 let it through  2 ask me  3 type your own
           >  
           Why? (a few words, Enter to skip) 
           Saved. Dependencies: 1 of 30

      Checked 2."
    `);
  });

  it("teach: it depends", async () => {
    open();
    store.upsertV3(rec("h1", { source: "history", choice: "check", outcome: undefined, pCheck: undefined }));
    const io = scriptedPrompter(["d", "whether tests exist"]);
    await teachSession(store, io, "dependencies", { now: NOW, dir: t.env.personifyDir });
    expect(io.out.join("\n")).toMatchInlineSnapshot(`
      "Dependencies: 15 more examples needed to start helping.
      From your own sessions. (y = yes, fine · n = no, ask me · d = it depends · s = skip · q = quit)

      1/1  Claude Code · app · 11:59
           The agent: npm install left-pad
           Let it go ahead without a word? y/n/d/s  
           On what? (e.g. "whether tests exist", "if it's a prototype") 
           Saved: it depends.

      Checked 0."
    `);
  });

  it("the follow-up question", async () => {
    open();
    store.upsertV3(rec("r1", { context: "ran: git push --force", kind: "git" }));
    setPending(store, { id: "r1", at: NOW.toISOString(), how: "override" });
    const io = scriptedPrompter([""]);
    await askPendingWhy(io, store, NOW);
    expect(io.out.join("\n")).toMatchInlineSnapshot(`"Last time you let "git push --force" through. Why? (Enter to skip) "`);
  });
});
