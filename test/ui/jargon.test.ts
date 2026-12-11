/** Renders every default screen and message, and fails on any word a new user shouldn't have to know. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installFor } from "../../src/cli/connect.js";
import type { DaemonControl } from "../../src/cli/daemonControl.js";
import { disconnect } from "../../src/cli/disconnect.js";
import { doctorCommand } from "../../src/cli/doctorCmd.js";
import { offerStatusLine, statusLineSetup } from "../../src/cli/statusLineCmd.js";
import { watchCommand } from "../../src/cli/watchCmd.js";
import { sessionAuditCommand } from "../../src/cli/sessionAuditCmd.js";
import { forgetAll, forgetRule } from "../../src/cli/forget.js";
import { errorLines, main } from "../../src/cli/index.js";
import { runInit } from "../../src/cli/init.js";
import { scriptedPrompter } from "../../src/cli/io.js";
import { pauseCommand } from "../../src/cli/pauseCmd.js";
import { redlinesCommand } from "../../src/cli/redlinesCmd.js";
import { listRulesLines } from "../../src/cli/rulesCmd.js";
import { logCommand, reviewCommand, whyCommand } from "../../src/cli/v3Cmds.js";
import { awayReason } from "../../src/daemon/away.js";
import { firstAnswerNotice } from "../../src/daemon/firstAnswer.js";
import type { Store } from "../../src/daemon/store.js";
import { doneReason } from "../../src/engine/behaviour/done.js";
import { answerReason } from "../../src/engine/behaviour/question.js";
import type { LlmClient } from "../../src/engine/llm.js";
import { buildChecklist } from "../../src/engine/stopCheck.js";
import { homeLines } from "../../src/ui/home.js";
import { reviewSession, teachSession } from "../../src/ui/review.js";
import { settingsCommand } from "../../src/cli/settingsCmd.js";
import { askShare, shareCommand, TEXT_QUESTION } from "../../src/cli/shareCmd.js";
import { meLines } from "../../src/persona/me.js";
import { DEPENDS_QUESTION } from "../../src/persona/conditions.js";
import { WHY_PROMPT } from "../../src/persona/reason.js";
import { onText, stuckLine, suggestText, teachText, verySureText } from "../../src/ui/autoOn.js";
import { kindRows } from "../../src/ui/kinds.js";
import { announceKinds, dailyDigest } from "../../src/ui/notify.js";
import { markPaused } from "../../src/ui/paused.js";
import { switchCommand } from "../../src/ui/switch.js";
import { HABIT, LEARNING_LINE, UI, UI_KINDS } from "../../src/ui/words.js";
import { heldText, steerText } from "../../src/v3/consult.js";
import { DECISION_KINDS } from "../../src/v3/taxonomy.js";
import { makeRepo, projectDirFor, tempHome } from "../cli/helpers.js";
import { calls, readyPrompts, setUp } from "./seed.js";
import { call, day, NOW } from "./seedDay.js";

const BANNED =
  /\bshadow(?:ed)?\b|\bwatching\b|\bwatch-only\b|\bwatched\b|\bECE\b|\bBrier\b|calibration error|ask_or_proceed|file_placement|library_choice|done_ness|error_handling|check_in\b|predicted:|\bkind:|\bv3\b|\bhooks?\b|\bMCP\b|\bdaemon\b|\bconsult\b|\bgates?\b|\barm\b|\bprior\b/i;

const clean = (where: string, text: string): void => {
  const bad = text.split("\n").filter((l) => BANNED.test(l));
  expect(bad, where).toEqual([]);
};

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
  mkdirSync(t.env.codexDir, { recursive: true });
  writeFileSync(t.env.claudeSettingsPath, JSON.stringify({ model: "x" }));
}

/** One of every kind of call. */
function everyCall(store: Store): void {
  day(store);
  for (const [i, c] of [
    call({ id: "upfront", event: "prompt_submit", outcome: "ask", shadow: true, kind: "ask_or_proceed", context: "predicted: risk, error_handling, check_in", reason: "up-front questions: error_handling, check_in (shadow)", worth: true }),
    call({ id: "x:answered", reason: "answered the permission prompt for you", kind: "ask_or_proceed" }),
    call({ id: "x:sentback", event: "stop", outcome: "steer", context: "stopped the agent from finishing", reason: "sent back before finishing (your done rules, a question, or the work check)", kind: "done", worth: true }),
    call({ id: "ask", outcome: "ask", shadow: true, unsure: true, reason: "unsure what they'd want (this kind hasn't earned asking, so it only watched)", kind: "dependency", worth: true }),
    call({ id: "judge", outcome: "hold", reason: "the agent asked judge: you'd likely say no", context: "asked judge: add a package", worth: true }),
    call({ id: "said", outcome: "steer", reason: "you said not to commit (already reminded)", pCheck: undefined, worth: true }),
    call({ id: "blocked", outcome: "steer", reason: "blocked: it conflicts with one of their rules", pCheck: undefined, worth: true }),
    call({ id: "fine", reason: "would steer; held back by noise control", worth: true }),
    call({ id: "engine-hold", outcome: "hold", reason: "red line: held for the user", pCheck: undefined, worth: true }),
  ].entries())
    store.upsertV3({ ...c, ts: new Date(NOW.getTime() - (20 - i) * 60_000).toISOString() });
}

describe("no jargon on any default screen", () => {
  it("catches the banned words", () => {
    for (const bad of ["in shadow", "WATCHING", "ECE 0.01", "kind: scope", "the daemon", "hooks installed", "ask_or_proceed", "v3 model"]) expect(BANNED.test(bad)).toBe(true);
  });

  it("how you decide, and the new questions", () => {
    t = tempHome();
    const store = setUp(t.env);
    everyCall(store);
    for (const kind of DECISION_KINDS) calls(store, kind, 12, 11);
    const lines = meLines(store.listV3(), store.getSettings("local")!.redLines);
    store.close();
    for (const kind of DECISION_KINDS) expect(lines.join("\n")).toContain(UI_KINDS.map((k) => UI[k]).find((w) => w.kind === kind)!.label);
    clean("me", lines.join("\n"));
    clean("me, nothing yet", meLines([], []).join("\n"));
    clean("questions", [...TEXT_QUESTION, DEPENDS_QUESTION, WHY_PROMPT].join("\n"));
  });

  it("init, asked and --yes", async () => {
    for (const yes of [false, true]) {
      t = tempHome();
      seedSessions();
      const io = scriptedPrompter(yes ? [] : ["wat", "?", "", "huh", "", "huh", ""]);
      await runInit({ io, env: t.env, daemon, llm: () => llm, pathVar: "", yes });
      clean(`init yes=${yes}`, io.out.join("\n"));
      t.cleanup();
    }
  });

  it("home and status in every state", async () => {
    t = tempHome();
    const render = async (where: string): Promise<void> => {
      for (const all of [false, true]) clean(where, (await homeLines(t.env, { daemon, probe: async () => ({ kind: "no_server", url: "u", wanted: "m" }), now: () => NOW, all })).join("\n"));
    };
    await render("not set up");
    const store = setUp(t.env);
    await render("no agent");
    mkdirSync(t.env.claudeDir, { recursive: true });
    installFor(t.env, "claude_code");
    await render("service down");
    everyCall(store);
    readyPrompts(t.env);
    calls(store, "naming", 40, 38);
    await render("ready");
    for (const ui of UI_KINDS) markPaused(store, ui, "you undid a change it sent back");
    await render("paused");
    store.close();
  });

  it("log, why and review", async () => {
    t = tempHome();
    const store = setUp(t.env);
    everyCall(store);
    const log = logCommand(["--all"], t.env, NOW).lines.join("\n");
    clean("log", log);
    for (const [, n] of log.matchAll(/^\s*(\d+)\s+\d\d:\d\d/gm)) clean(`why ${n}`, whyCommand([n!], t.env, NOW).lines.join("\n"));
    clean("session log", logCommand(["--session", "s1"], t.env, NOW).lines.join("\n"));
    const io = scriptedPrompter(Array(40).fill("y"));
    await reviewSession(store, io, { now: NOW, dir: t.env.personifyDir });
    clean("review", io.out.join("\n"));
    const none = scriptedPrompter([]);
    await reviewCommand([], t.env, none);
    clean("review, nothing left", none.out.join("\n"));
    store.close();
  });

  it("turning on by itself: notices, settings and teaching", async () => {
    t = tempHome();
    const store = setUp(t.env);
    for (const ui of UI_KINDS) clean(ui, [onText(ui, 31, 33), suggestText(ui, 13, 15), teachText(ui, 9), teachText(ui, 1)].join("\n"));
    clean("very sure", verySureText(60, 60));
    for (const args of [[], ["auto-on", "off"], ["auto-on", "on"], ["x"]]) clean("settings", settingsCommand(args, t.env).lines.join("\n"));
    calls(store, "naming", 20, 11);
    for (const r of kindRows(store, t.env.personifyDir)) clean("stuck", stuckLine(r) ?? "");
    for (let i = 0; i < 6; i++) store.upsertV3({ ...call({ id: `h${i}`, context: `ran: npm run s${i}`, kind: "done" }), source: "history", pCheck: undefined });
    for (const ui of ["prompts", "done", "docs"] as const) {
      const io = scriptedPrompter(["huh", "y", "n", "s", "q"]);
      await teachSession(store, io, ui, { now: NOW, dir: t.env.personifyDir });
      clean(`teach ${ui}`, io.out.join("\n"));
    }
    store.close();
  });

  it("doctor, the status line and watch", async () => {
    t = tempHome();
    mkdirSync(t.env.claudeDir, { recursive: true });
    clean("doctor", (await doctorCommand(t.env, { daemon, probe: async () => ({ kind: "no_server", url: "u", wanted: "m" }), pathVar: "", now: () => NOW })).lines.join("\n"));
    for (const [answers, yes] of [[[""], false], [["y"], false], [[], true]] as const) {
      writeFileSync(t.env.claudeSettingsPath, JSON.stringify({ statusLine: { type: "command", command: "echo x" } }));
      const io = scriptedPrompter([...answers]);
      await offerStatusLine(io, t.env, yes);
      clean("status line offer", io.out.join("\n"));
    }
    for (const args of [["add"], ["off"], ["off"], ["x"]]) clean("statusline", statusLineSetup(args, t.env).lines.join("\n"));
    const store = setUp(t.env);
    everyCall(store);
    store.close();
    const out: string[] = [];
    await watchCommand(t.env, { once: true, print: (l) => out.push(l), now: NOW });
    clean("watch", out.join("\n"));
    for (const args of [[], ["--list"], ["2"], ["99"], ["x"]]) clean(`audit ${args.join(" ")}`, sessionAuditCommand(args, t.env, { now: NOW }).lines.join("\n"));
  });

  it("on and off, in every state", () => {
    t = tempHome();
    const store = setUp(t.env);
    const run = (): void => {
      for (const name of [...UI_KINDS.map((k) => UI[k].names[0]!), "all", "nonsense"]) for (const sub of ["on", "off"] as const) clean(`${sub} ${name}`, switchCommand(sub, [name], t.env).lines.join("\n"));
      clean("on", switchCommand("on", [], t.env).lines.join("\n"));
    };
    run();
    readyPrompts(t.env);
    calls(store, "naming", 40, 38);
    run();
    for (const name of ["ask_or_proceed", "done_prompts", "scope"]) clean(`auto on ${name}`, switchCommand("on", [name], t.env, true).lines.join("\n"));
    store.close();
  });

  it("help, unknown commands and errors", async () => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
    expect(await main(["--help"])).toBe(0);
    expect(await main(["bogus"])).toBe(1);
    clean("help", out.join("\n"));
    expect(out.join("\n")).toContain(`There's no command "bogus".`);
    for (const cmd of ["init", "log", "review", "why", "on / off", "redlines", "pause", "disconnect"]) expect(out.join("\n")).toContain(`  ${cmd}`);
    const failed = errorLines(new Error("the file is read-only"), ["pause"], false);
    expect(failed).toEqual(["personify: that didn't work: the file is read-only", "To see the details, run: personify pause --debug"]);
    expect(errorLines(new Error("x"), [], true)[0]).toContain("at ");
  });

  it("the other everyday commands", async () => {
    t = tempHome();
    setUp(t.env).close();
    mkdirSync(t.env.claudeDir, { recursive: true });
    installFor(t.env, "claude_code");
    const io = scriptedPrompter(["remove force push", ""]);
    await redlinesCommand(t.env, io);
    clean("redlines", io.out.join("\n"));
    clean("pause usage", pauseCommand([], t.env).lines.join("\n"));
    clean("pause", pauseCommand(["--repo", t.home], t.env).lines.join("\n"));
    clean("rules", listRulesLines(t.env).join("\n"));
    clean("forget rule", forgetRule(t.env, "zzzz").lines.join("\n"));
    clean("disconnect", (await disconnect(t.env, daemon)).lines.join("\n"));
    clean("disconnect again", (await disconnect(t.env, daemon)).lines.join("\n"));
    const wipe = scriptedPrompter(["y", "n"]);
    const r = await forgetAll(t.env, wipe, { daemon });
    clean("forget all", [...wipe.out, ...r.lines].join("\n"));
  });

  it("sharing: the question, share, doctor", async () => {
    t = tempHome();
    mkdirSync(t.env.claudeDir, { recursive: true });
    const asked = scriptedPrompter(["n"], { tty: true });
    await askShare(asked, t.env);
    clean("question", asked.out.join("\n"));
    setUp(t.env).close();
    const processEnv = {};
    for (const args of [["status"], ["on"], ["status"], ["--preview"], ["off"], ["--preview"], ["--delete"], ["x"]]) {
      const r = await shareCommand(args, t.env, { processEnv, url: "http://127.0.0.1:9/api/ingest" });
      // The preview itself is the data, shown as it is; everything around it is plain.
      clean(`share ${args.join(" ")}`, [...r.notes, ...(args[0] === "--preview" ? [] : r.lines)].join("\n"));
    }
  });

  it("notifications and messages to the agent", () => {
    t = tempHome();
    const store = setUp(t.env);
    everyCall(store);
    readyPrompts(t.env);
    markPaused(store, "done", "you undid a change it sent back");
    const notes: string[] = [];
    const ok = async () => ({ ok: true }) as never;
    const notifier = { desktop: (a: string, b: string) => (notes.push(`${a}: ${b}`), ok()), slack: ok };
    dailyDigest(store, notifier, new Date(2026, 0, 15, 19, 0));
    announceKinds(store, t.env.personifyDir, notifier);
    expect(notes.length).toBeGreaterThanOrEqual(3);
    clean("notifications", notes.join("\n"));
    const rule = { id: "r", text: "Run it end to end", decisionType: "done_ness", scope: { kind: "global" }, timesSeen: 3, strength: "strong", lastSeen: NOW.toISOString(), sourceDecisionIds: [], confirmedByUser: true, active: true } as never;
    const d = { store };
    const said = [
      firstAnswerNotice("Bash: npm test", 3, 3),
      awayReason("the user"),
      doneReason("the user", [rule]),
      buildChecklist("add a button", [rule]),
      answerReason("the user", [{ question: "q?", choice: "yes" }]),
      heldText(d, "ran: git push -f"),
      ...DECISION_KINDS.map((kind) => steerText(d, { kind, pCheck: 0.9, confidence: 0.9, pick: "check", threshold: 0.8, abstain: false, usedModel: false, prior: { level: "kind", kindN: 12, kindCheck: 9, n: 0, exactN: 0, check: 0 } as never }, undefined)),
      ...Object.values(HABIT),
      LEARNING_LINE,
    ];
    clean("agent messages", said.join("\n"));
    store.close();
  });
});
