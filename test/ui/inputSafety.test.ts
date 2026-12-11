import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonControl } from "../../src/cli/daemonControl.js";
import { runInit } from "../../src/cli/init.js";
import { readlinePrompter, scriptedPrompter } from "../../src/cli/io.js";
import { isInstalled } from "../../src/daemon/install/claudeCode.js";
import { tempHome } from "../cli/helpers.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

const tick = (ms = 150): Promise<void> => new Promise((r) => setTimeout(r, ms));
const terminal = (): PassThrough & { isTTY?: boolean } => Object.assign(new PassThrough(), { isTTY: true });
const sink = (): { stream: PassThrough; text: () => string } => {
  const stream = new PassThrough();
  let out = "";
  stream.on("data", (d) => (out += String(d)));
  return { stream, text: () => out };
};
const daemon: DaemonControl = { isUp: async () => false, start: async () => ({ started: true }), stop: async () => ({ stopped: true }) };

describe("a pasted block never answers the questions", () => {
  it("at a terminal, what was typed before the question is thrown away", async () => {
    const input = terminal();
    const out = sink();
    const io = readlinePrompter(input, out.stream);
    const first = io.ask("one?");
    await tick();
    input.write("yes\npersonify status\nn\n"); // one paste
    expect(await first).toBe("yes");
    await tick();
    const second = io.ask("two?");
    await tick();
    input.write("real answer\n");
    expect(await second).toBe("real answer");
    io.close();
  });

  it("piped input is a script and is kept", async () => {
    const input = new PassThrough();
    const io = readlinePrompter(input, sink().stream);
    input.end("a\nb\n");
    await tick();
    expect([await io.ask("1?"), await io.ask("2?")]).toEqual(["a", "b"]);
    io.close();
  });

  it("a flood into init: the first line is re-asked, the rest are dropped, nothing is connected by it", async () => {
    t = tempHome();
    mkdirSync(t.env.claudeDir, { recursive: true });
    const input = terminal();
    const out = sink();
    const io = readlinePrompter(input, out.stream);
    const run = runInit({ io, env: t.env, daemon, llm: () => undefined, pathVar: "" });
    await tick(300);
    input.write("personify status\npersonify auto on all\ny\ny\ny\n");
    await tick(300);
    // Still on the red lines question: the pasted "y" lines did not walk on.
    expect(out.text()).toContain('Didn\'t understand "personify status"');
    expect(out.text()).not.toContain("Step 3 of 3");
    expect(isInstalled(t.env.claudeSettingsPath)).toBe(false);
    input.write("\n");
    await tick(300);
    input.write("n\n");
    await tick(300);
    expect(out.text()).toContain("Share? [Y/n]");
    input.write("n\n");
    expect((await run).completed).toBe(true);
    io.close();
  });

  it("an invalid answer re-asks at every step", async () => {
    t = tempHome();
    mkdirSync(t.env.claudeDir, { recursive: true });
    const io = scriptedPrompter(["wat", "", "maybe", "n"]);
    await runInit({ io, env: t.env, daemon, llm: () => undefined, pathVar: "" });
    const text = io.out.join("\n");
    expect(text).toContain('Didn\'t understand "wat"');
    expect(text).toContain("Press Enter to connect, c to choose, or n for none.");
    expect(isInstalled(t.env.claudeSettingsPath)).toBe(false);
  });
});

describe("Ctrl-C", () => {
  it("while connecting, takes out what this run put in", async () => {
    t = tempHome();
    mkdirSync(t.env.claudeDir, { recursive: true });
    writeFileSync(t.env.claudeSettingsPath, JSON.stringify({ model: "x" }));
    let stop: (() => Promise<void>) | undefined;
    const codes: number[] = [];
    const log: string[] = [];
    const interrupted: DaemonControl = {
      isUp: async () => false,
      // Ctrl-C arrives after the agent is connected, while the service is starting.
      start: async () => {
        expect(isInstalled(t.env.claudeSettingsPath)).toBe(true);
        await stop!();
        return { started: true };
      },
      stop: async () => (log.push("stop"), { stopped: true }),
    };
    // No past repos here, so the first question is the red lines: Enter, then Enter to connect.
    const io = scriptedPrompter(["", ""]);
    await runInit({ io, env: t.env, daemon: interrupted, llm: () => undefined, pathVar: "", onInterrupt: (fn) => ((stop = fn), () => {}), exit: (c) => void codes.push(c) });
    expect(isInstalled(t.env.claudeSettingsPath)).toBe(false);
    expect(JSON.parse(readFileSync(t.env.claudeSettingsPath, "utf8")).model).toBe("x");
    expect(log).toEqual(["stop"]);
    expect(codes).toEqual([130]);
    expect(io.out.join("\n")).toContain("Stopped. Nothing was connected");
    expect(existsSync(t.env.cursorHooksPath)).toBe(false);
  });
});
