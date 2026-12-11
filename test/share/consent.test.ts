/** Asked once, Enter is yes, and never when something says not to. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonControl } from "../../src/cli/daemonControl.js";
import { doctorCommand } from "../../src/cli/doctorCmd.js";
import { main } from "../../src/cli/index.js";
import { runInit } from "../../src/cli/init.js";
import { readlinePrompter, scriptedPrompter } from "../../src/cli/io.js";
import { askShare, mayAskAfter, shareCommand } from "../../src/cli/shareCmd.js";
import { statusLines } from "../../src/cli/status.js";
import { homeLines } from "../../src/ui/home.js";
import { queueDir, readShare, sharingOn, turnOff, turnOn } from "../../src/share/state.js";
import { openStore } from "../../src/daemon/store.js";
import { tempHome } from "../cli/helpers.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  t?.cleanup();
});

const daemon: DaemonControl = { isUp: async () => false, start: async () => ({ started: true }), stop: async () => ({ stopped: true }) };

function home(): void {
  t = tempHome();
  mkdirSync(t.env.claudeDir, { recursive: true });
  writeFileSync(t.env.claudeSettingsPath, "{}");
}
const init = (answers: string[], opts: { tty?: boolean; yes?: boolean } = {}) => {
  const io = scriptedPrompter(answers, { tty: opts.tty ?? false });
  return runInit({ io, env: t.env, daemon, llm: () => undefined, pathVar: "", ...(opts.yes ? { yes: true } : {}) }).then(() => io.out.join("\n"));
};
const state = () => readShare(t.env.personifyDir);

describe("the question in init", () => {
  it("is asked after connecting, and Enter means yes", async () => {
    home();
    // Red lines, connect, status line, share.
    const out = await init(["", "", "", ""], { tty: true });
    expect(out.indexOf("Help improve Personify?")).toBeGreaterThan(out.indexOf("Claude Code connected"));
    expect(out).toContain("Sends usage numbers and redacted examples once a day. Never code, prompts,\nfile names, repo names or keys. See it: personify share --preview");
    expect(out).toContain("Share? [Y/n]");
    expect(sharingOn(state())).toBe(true);
  });

  it("n means no, and it isn't asked again", async () => {
    home();
    await init(["", "", "", "n"], { tty: true });
    expect(state()?.consent).toBe("off");
    expect(state()?.installId).toBeUndefined();
    expect(await init(["", ""], { tty: true })).not.toContain("Help improve Personify?");
    expect(await init([], { yes: true })).not.toContain("Help improve Personify?");
    expect(state()?.consent).toBe("off");
  });

  it("closed input records nothing", async () => {
    home();
    await init(["", "", ""], { tty: true });
    expect(state()).toBeUndefined();
  });

  it("--yes takes yes, with or without a terminal", async () => {
    home();
    expect(await init([], { yes: true })).toContain("Sharing: on (--yes takes the recommended answer)");
    expect(sharingOn(state())).toBe(true);
  });

  it("is not asked without a terminal and without --yes", async () => {
    home();
    expect(await init(["", ""])).not.toContain("Help improve Personify?");
    expect(state()).toBeUndefined();
  });

  it.each(["PERSONIFY_NO_SHARE", "DO_NOT_TRACK", "CI"])("is not asked and nothing is on when %s is set", async (name) => {
    home();
    vi.stubEnv(name, "1");
    expect(await init([], { yes: true })).not.toContain("Help improve Personify?");
    expect(state()).toBeUndefined();
    expect((await shareCommand(["on"], t.env)).lines[0]).toContain(name);
    expect(state()).toBeUndefined();
  });
});

describe("the arrow-key question", () => {
  const tick = () => new Promise((r) => setTimeout(r, 200));
  const answer = async (keys: string) => {
    home();
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
    const output = Object.assign(new PassThrough(), { isTTY: true });
    let screen = "";
    output.on("data", (d) => (screen += String(d)));
    const io = readlinePrompter(input, output);
    const run = askShare(io, t.env);
    await tick();
    input.write(keys);
    const r = await run;
    io.close();
    return { r, screen };
  };

  it("starts on Yes", async () => {
    const { r, screen } = await answer("\r");
    expect(r).toBe("on");
    expect(screen).toContain("file names, repo names or keys. See it: personify share --preview\n\n");
    expect(screen).toContain("❯ Yes, share\n  No\n");
  });

  it("n picks No", async () => {
    expect((await answer("n")).r).toBe("off");
  });
});

describe("installs from before the question", () => {
  it("are asked after a command typed at a terminal, once", async () => {
    home();
    expect(mayAskAfter("home", t.env, true)).toBe(false); // never set up
    openStore(t.env.dbPath).close();
    expect(mayAskAfter("home", t.env, true)).toBe(true);
    expect(mayAskAfter("home", t.env, false)).toBe(false);
    expect(mayAskAfter("home", t.env, true, { DO_NOT_TRACK: "1" })).toBe(false);
    for (const inside of ["statusline", "mcp", "watch", "init", "share", "disconnect", "forget"]) expect(mayAskAfter(inside, t.env, true), inside).toBe(false);
    turnOff(t.env.personifyDir);
    expect(mayAskAfter("home", t.env, true)).toBe(false);
  });

  it("a command with no terminal asks nothing and records nothing", async () => {
    home();
    openStore(join(process.env.HOME!, ".personify", "personify.db")).close();
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
    await main(["--help"]);
    await main(["pause", "--nonsense"]);
    expect(out.join("\n")).not.toContain("Help improve");
    expect(readShare(join(process.env.HOME!, ".personify"))).toBeUndefined();
  });
});

describe("personify share", () => {
  it("on, status, off, and what shows elsewhere", async () => {
    home();
    openStore(t.env.dbPath).close();
    const doctor = async () => (await doctorCommand(t.env, { daemon, probe: async () => ({ kind: "no_server", url: "u", wanted: "m" }), pathVar: "" })).lines;
    expect((await shareCommand([], t.env)).lines.join("\n")).toContain("You haven't been asked yet. Nothing is sent.");
    expect(await doctor()).toContain("Sharing: off");

    await shareCommand(["on"], t.env);
    const s = (await shareCommand(["status"], t.env)).lines.join("\n");
    expect(s).toContain("Sharing: on");
    expect(s).toContain("Last sent:  never");
    expect(s).toMatch(/Next send:  after \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
    expect(s).toContain(`Install id: ${state()!.installId}`);
    expect(await doctor()).toContain("Sharing: on");
    expect((await statusLines(t.env, daemon)).join("\n")).toContain("Sharing: on");
    // Not on the home screen itself, only under details.
    expect((await homeLines(t.env, { daemon, probe: async () => ({ kind: "no_server", url: "u", wanted: "m" }), all: true })).join("\n")).not.toContain("Sharing");

    mkdirSync(queueDir(t.env.personifyDir), { recursive: true });
    writeFileSync(join(queueDir(t.env.personifyDir), "1-000.json"), "{}");
    await shareCommand(["off"], t.env);
    expect(existsSync(queueDir(t.env.personifyDir))).toBe(false);
    expect(sharingOn(state())).toBe(false);
    expect((await shareCommand(["bogus"], t.env)).code).toBe(1);
  });

  it("keeps the same id off and on again; the id comes from nothing on the machine", async () => {
    home();
    const first = turnOn(t.env.personifyDir);
    turnOff(t.env.personifyDir);
    expect(turnOn(t.env.personifyDir).installId).toBe(first.installId);
    const second = tempHome();
    expect(turnOn(second.env.personifyDir).installId).not.toBe(first.installId);
    second.cleanup();
  });
});
