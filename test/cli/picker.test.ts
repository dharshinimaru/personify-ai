import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonControl } from "../../src/cli/daemonControl.js";
import { runInit } from "../../src/cli/init.js";
import { readlinePrompter, scriptedPrompter } from "../../src/cli/io.js";
import { keysOf, pick, pickMany } from "../../src/cli/picker.js";
import { isInstalled } from "../../src/daemon/install/claudeCode.js";
import { tempHome } from "./helpers.js";

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const tick = (ms = 120): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A fake terminal: remembers whether it is in raw mode. */
function fakeTty() {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    modes: [] as boolean[],
    setRawMode(raw: boolean) {
      this.isRaw = raw;
      this.modes.push(raw);
    },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true });
  let screen = "";
  output.on("data", (d) => (screen += String(d)));
  return { input, output, screen: () => screen };
}

const OPTIONS = [
  { label: "Yes, share", value: "yes", key: "y" },
  { label: "No", value: "no", key: "n" },
];

async function press(keys: string[], initial = 0) {
  const tty = fakeTty();
  const answer = pick(tty.input, tty.output, { intro: ["Help?"], options: OPTIONS, initial }, 5);
  await tick(30);
  for (const k of keys) {
    tty.input.write(k);
    await tick(5);
  }
  return { r: await answer, tty };
}

describe("the arrow-key picker", () => {
  it("starts on the recommended choice and Enter takes it", async () => {
    const { r, tty } = await press(["\r"]);
    expect(r).toEqual({ kind: "picked", value: "yes" });
    expect(tty.screen()).toContain("❯ Yes, share\n  No\n");
    expect(tty.input.isRaw).toBe(false);
    expect(tty.screen().lastIndexOf("\x1b[?25h")).toBeGreaterThan(tty.screen().lastIndexOf("\x1b[?25l"));
  });

  it("moves with the arrows, wrapping at the ends", async () => {
    expect((await press([DOWN, "\r"])).r).toEqual({ kind: "picked", value: "no" });
    expect((await press([DOWN, UP, "\r"])).r).toEqual({ kind: "picked", value: "yes" });
    expect((await press([UP, "\r"])).r).toEqual({ kind: "picked", value: "no" });
    expect((await press([DOWN + DOWN, "\r"])).r).toEqual({ kind: "picked", value: "yes" });
    expect((await press(["\r"], 1)).r).toEqual({ kind: "picked", value: "no" });
  });

  it("takes y and n at once", async () => {
    expect((await press(["n"])).r).toEqual({ kind: "picked", value: "no" });
    expect((await press(["Y"], 1)).r).toEqual({ kind: "picked", value: "yes" });
  });

  it("puts the terminal back on Ctrl-C, Ctrl-D and closed input", async () => {
    for (const key of ["\x03", "\x04"]) {
      const { r, tty } = await press([key]);
      expect(r).toEqual({ kind: key === "\x03" ? "interrupt" : "eof" });
      expect(tty.input.isRaw).toBe(false);
      expect(tty.input.modes).toEqual([true, false]);
    }
    const tty = fakeTty();
    const answer = pick(tty.input, tty.output, { options: OPTIONS }, 5);
    await tick(30);
    tty.input.end();
    expect(await answer).toEqual({ kind: "eof" });
    expect(tty.input.isRaw).toBe(false);
  });

  it("ignores a paste and what was typed before the question", async () => {
    expect(keysOf("personify status\ny\n")).toEqual([]);
    expect(keysOf("y\r")).toEqual([]);
    const tty = fakeTty();
    tty.input.write("n"); // typed ahead
    const answer = pick(tty.input, tty.output, { options: OPTIONS }, 20);
    await tick(60);
    tty.input.write("n\nn\n");
    await tick(10);
    tty.input.write("\r");
    expect(await answer).toEqual({ kind: "picked", value: "yes" });
  });

  it("ticks several, all ticked to start", async () => {
    const run = async (keys: string[]) => {
      const tty = fakeTty();
      const answer = pickMany(tty.input, tty.output, { options: [{ label: "a", value: 1 }, { label: "b", value: 2 }] }, 5);
      await tick(30);
      for (const k of keys) {
        tty.input.write(k);
        await tick(5);
      }
      return answer;
    };
    expect(await run(["\r"])).toEqual({ kind: "picked", value: [1, 2] });
    expect(await run([" ", "\r"])).toEqual({ kind: "picked", value: [2] });
    expect(await run(["a", DOWN, " ", "\r"])).toEqual({ kind: "picked", value: [2] });
  });
});

describe("the prompter at a terminal", () => {
  it("offers the picker only where the terminal can do it", () => {
    const tty = fakeTty();
    const full = readlinePrompter(tty.input, tty.output);
    expect(full.select).toBeDefined();
    expect(full.interactive).toBe(true);
    full.close();
    const piped = readlinePrompter(new PassThrough(), tty.output);
    expect(piped.select).toBeUndefined();
    expect(piped.interactive).toBe(false);
    piped.close();
    const noRaw = readlinePrompter(Object.assign(new PassThrough(), { isTTY: true }), tty.output);
    expect(noRaw.select).toBeUndefined();
    expect(noRaw.interactive).toBe(true);
    noRaw.close();
    expect(scriptedPrompter([]).select).toBeUndefined();
  });

  it("a choice, then a typed answer, on the same input", async () => {
    const tty = fakeTty();
    const io = readlinePrompter(tty.input, tty.output);
    const first = io.select!({ options: OPTIONS });
    await tick();
    tty.input.write(DOWN);
    tty.input.write("\r");
    expect(await first).toBe("no");
    const typed = io.ask("which?");
    await tick();
    tty.input.write("remove migrations\n");
    expect(await typed).toBe("remove migrations");
    expect(io.eof()).toBe(false);
    io.close();
  });

  it("Ctrl-C calls the interrupt and nothing after the question runs", async () => {
    const tty = fakeTty();
    let interrupted = 0;
    const io = readlinePrompter(tty.input, tty.output, () => void interrupted++);
    let went = false;
    void io.select!({ options: OPTIONS }).then(() => (went = true));
    await tick();
    tty.input.write("\x03");
    await tick();
    expect(interrupted).toBe(1);
    expect(went).toBe(false);
    expect(tty.input.isRaw).toBe(false);
    io.close();
  });
});

describe("init with the picker", () => {
  let t: ReturnType<typeof tempHome>;
  afterEach(() => t?.cleanup());
  const daemon: DaemonControl = { isUp: async () => false, start: async () => ({ started: true }), stop: async () => ({ stopped: true }) };

  it("keeps red lines and connects with Enter, and a No highlight is one arrow away", async () => {
    for (const keys of [["\r", "\r", "\r"], ["\r", DOWN, DOWN, "\r"]]) {
      t = tempHome();
      mkdirSync(t.env.claudeDir, { recursive: true });
      writeFileSync(t.env.claudeSettingsPath, JSON.stringify({ model: "x" }));
      const tty = fakeTty();
      const io = readlinePrompter(tty.input, tty.output);
      let done = false;
      const run = runInit({ io, env: t.env, daemon, llm: () => undefined, pathVar: "" }).then((r) => ((done = true), r));
      let i = 0;
      // One key per question; anything left over takes the highlighted answer.
      while (!done) {
        await tick(250);
        if (!done) tty.input.write(keys[i++] ?? "\r");
      }
      expect((await run).completed).toBe(true);
      expect(isInstalled(t.env.claudeSettingsPath)).toBe(keys.length === 3);
      expect(JSON.parse(readFileSync(t.env.claudeSettingsPath, "utf8")).model).toBe("x");
      expect(tty.screen()).toContain("❯ Keep these\n  Edit\n");
      expect(tty.input.isRaw).toBe(false);
      io.close();
      t.cleanup();
    }
  }, 20_000);
});
