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
import { needsTextAsk, queueDir, readShare, sharingOn, textOn, turnOff, turnOn } from "../../src/share/state.js";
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
  const answer = async (...keys: string[]) => {
    home();
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
    const output = Object.assign(new PassThrough(), { isTTY: true });
    let screen = "";
    output.on("data", (d) => (screen += String(d)));
    const io = readlinePrompter(input, output);
    const run = askShare(io, t.env);
    for (const k of keys) {
      await tick();
      input.write(k);
    }
    const r = await run;
    io.close();
    return { r, screen };
  };

  it("starts on Yes, both times", async () => {
    const { r, screen } = await answer("\r", "\r");
    expect(r).toBe("on");
    expect(screen).toContain("file names, repo names or keys. See it: personify share --preview\n\n");
    expect(screen).toContain("❯ Yes, share\n  No\n");
    expect(screen).toContain("❯ Yes, share them\n  No, keep them on this Mac\n");
    expect(textOn(state())).toBe(true);
  });

  it("n picks No, and the second question is not asked", async () => {
    const { r, screen } = await answer("n");
    expect(r).toBe("off");
    expect(screen).not.toContain("short explanations");
  });
});

describe("the second question, for their own words", () => {
  it("comes right after the first, as written", async () => {
    home();
    const out = await init(["", "", "", "", ""], { tty: true });
    expect(out.indexOf("Also share your short explanations?")).toBeGreaterThan(out.indexOf("Help improve Personify?"));
    expect(out.slice(out.indexOf("Also share"))).toMatchInlineSnapshot(`
      "Also share your short explanations?
      Your own words when you say why (scrubbed of code, names, paths and secrets on this Mac first).

      Share them? [Y/n] 
      Your explanations: shared, scrubbed first. Keep them here instead: personify share text off

      You're set. For the next few days it only learns: your agents work exactly as before.
        Each kind turns on by itself once it has proven it matches you. You'll be told.
        Once a day: "Today: 41 calls. It agreed with you 39 times."
        See it any time: personify"
    `);
    expect(textOn(state())).toBe(true);
  });

  it("n keeps words here while the numbers are still shared", async () => {
    home();
    await init(["", "", "", "", "n"], { tty: true });
    expect(sharingOn(state())).toBe(true);
    expect(textOn(state())).toBe(false);
    expect(needsTextAsk(state())).toBe(false);
  });

  it("closed input records no answer, and it is asked again", async () => {
    home();
    await init(["", "", "", ""], { tty: true });
    expect(sharingOn(state())).toBe(true);
    expect(textOn(state())).toBe(false);
    expect(needsTextAsk(state())).toBe(true);
  });

  it("--yes answers both", async () => {
    home();
    expect(await init([], { yes: true })).toContain("Your explanations: shared, scrubbed first (--yes takes the recommended answer)");
    expect(textOn(state())).toBe(true);
  });

  it("someone who said yes earlier is asked only this, once", async () => {
    home();
    openStore(t.env.dbPath).close();
    turnOn(t.env.personifyDir);
    expect(textOn(state())).toBe(false);
    expect(mayAskAfter("home", t.env, true)).toBe(true);
    const io = scriptedPrompter([""], { tty: true });
    expect(await askShare(io, t.env)).toBe("on");
    expect(io.out.join("\n")).not.toContain("Help improve Personify?");
    expect(io.out.join("\n")).toContain("Share them? [Y/n]");
    expect(textOn(state())).toBe(true);
    expect(mayAskAfter("home", t.env, true)).toBe(false);
  });

  it("share text on|off, and only with sharing on", async () => {
    home();
    openStore(t.env.dbPath).close();
    const run = async (...a: string[]) => (await shareCommand(a, t.env)).lines.join("\n");
    expect(await run("text", "on")).toBe("Sharing is off. Turn it on first: personify share on");
    await run("on");
    expect(await run("status")).toContain("Your explanations: not asked yet, kept on this Mac");
    expect(await run("text", "on")).toContain("shared from now on");
    expect(await run("status")).toContain("Your explanations: shared, scrubbed first");
    expect(await run("text", "off")).toContain("kept on this Mac");
    expect(await run("status")).toContain("Your explanations: kept on this Mac");
    expect(textOn(state())).toBe(false);
    expect(await run("text")).toContain("usage:");
    // Turning sharing off forgets the second answer with the first.
    await run("text", "on");
    await run("off");
    await run("on");
    expect(textOn(state())).toBe(false);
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
