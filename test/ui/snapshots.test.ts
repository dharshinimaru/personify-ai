/** The words on init, help and every message an agent can be sent, exactly as written. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonControl } from "../../src/cli/daemonControl.js";
import { main } from "../../src/cli/index.js";
import { runInit } from "../../src/cli/init.js";
import { readlinePrompter, scriptedPrompter, type Prompter } from "../../src/cli/io.js";
import { awayReason } from "../../src/daemon/away.js";
import { openStore } from "../../src/daemon/store.js";
import { doneReason } from "../../src/engine/behaviour/done.js";
import { objectionReason } from "../../src/engine/behaviour/objection.js";
import { answerReason } from "../../src/engine/behaviour/question.js";
import type { LlmClient } from "../../src/engine/llm.js";
import { buildChecklist } from "../../src/engine/stopCheck.js";
import { heldText, steerText } from "../../src/v3/consult.js";
import { makeRepo, projectDirFor, tempHome } from "../cli/helpers.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => {
  vi.restoreAllMocks();
  t?.cleanup();
});

const daemon: DaemonControl = { isUp: async () => false, start: async () => ({ started: true }), stop: async () => ({ stopped: true }) };
const llm: LlmClient = {
  async complete({ user }) {
    const idx = [...user.matchAll(/"i":(\d+)/g)].map((m) => Number(m[1]));
    return JSON.stringify([{ text: "Prefer the stdlib over new dependencies", scope: "global", strength: "strong", sourceIndexes: idx }]);
  },
};

function seedSessions(): void {
  const repo = makeRepo(t.home, "myapp");
  const fixture = new URL("../fixtures/transcripts/correction.jsonl", import.meta.url);
  for (const s of ["a1", "a2"]) {
    const dir = join(t.env.claudeProjectsDir, projectDirFor(repo));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${s}.jsonl`), readFileSync(fixture, "utf8").replaceAll("/home/test/proj-alpha", repo).replaceAll("sess-alpha-0001", s));
  }
  writeFileSync(t.env.claudeSettingsPath, JSON.stringify({ model: "x" }));
}

/** The screen as seen, with this run's temporary folder and backup stamps taken out. */
const stable = (text: string): string =>
  text
    .replaceAll(t.home, "~")
    .replace(/personify-backup[-.\w]*/g, "personify-backup-X")
    .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:PORT");

async function init(io: Prompter): Promise<void> {
  await runInit({ io, env: t.env, daemon, llm: () => llm, pathVar: "" });
}

describe("init", () => {
  it("all three steps, taking the recommended answers", async () => {
    t = tempHome();
    seedSessions();
    const io = scriptedPrompter(["", "", ""]);
    await init(io);
    expect(stable(io.out.join("\n"))).toMatchSnapshot();
  });

  it("answers it doesn't understand are asked again", async () => {
    t = tempHome();
    seedSessions();
    const io = scriptedPrompter(["wat", "", "3", "", "maybe", "n"]);
    await init(io);
    expect(stable(io.out.join("\n"))).toMatchSnapshot();
  });

  it("a pasted block of commands", async () => {
    t = tempHome();
    seedSessions();
    const input = Object.assign(new PassThrough(), { isTTY: true });
    const output = new PassThrough();
    let screen = "";
    output.on("data", (d) => (screen += String(d)));
    const io = readlinePrompter(input, output);
    const tick = () => new Promise((r) => setTimeout(r, 400));
    const run = init(io);
    await tick();
    input.write("personify status\npersonify auto on all\ny\ny\n");
    // Red lines, connect, and the sharing question.
    for (const answer of ["", "", "n", "n"]) {
      await tick();
      input.write(`${answer}\n`);
    }
    await run;
    io.close();
    expect(stable(screen)).toMatchSnapshot();
  }, 15_000);
});

describe("help", () => {
  it("lists the everyday commands", async () => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
    await main(["--help"]);
    await main(["bogus"]);
    expect(out.join("\n")).toMatchSnapshot();
  });
});

describe("what an agent is told", () => {
  it("every message", () => {
    t = tempHome();
    const store = openStore(t.env.dbPath);
    const rule = { id: "r", text: "Run it end to end", decisionType: "done_ness", scope: { kind: "global" }, timesSeen: 3, strength: "strong", lastSeen: new Date(0).toISOString(), sourceDecisionIds: [], confirmedByUser: true, active: true } as never;
    const pred = { kind: "scope", pCheck: 0.87, confidence: 0.87, pick: "check", threshold: 0.8, abstain: false, usedModel: false, prior: { level: "kind", kindN: 12, kindCheck: 9 } } as never;
    expect({
      held: heldText({ store }, "ran: git push --force"),
      steered: steerText({ store }, pred, "app"),
      doneCheck: doneReason("the user", [rule]),
      checklist: buildChecklist("add a button", [rule]),
      againstARule: objectionReason("the user", [rule]),
      answered: answerReason("the user", [{ question: "Use date-fns?", choice: "yes" }]),
      away: awayReason("the user"),
    }).toMatchSnapshot();
    store.close();
  });
});
