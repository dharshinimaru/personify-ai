/** `personify statusline` prints the line; `statusline add` / `off` set it up or take it out. */
import { addStatusLine, removeStatusLine, statusState } from "../daemon/install/statusLine.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";

/** Closed input is never a yes. */
async function says(io: Prompter, question: string, byDefault: boolean): Promise<boolean> {
  const a = (await io.ask(question)).trim().toLowerCase();
  if (a === "" && io.eof()) return false;
  return a === "" ? byDefault : a === "y" || a === "yes";
}

const SET = "  ✓ Status line set: you'll see Personify under Claude Code's input box.";
const ADDED = "  ✓ Added Personify to the end of your status line. Yours still runs; disconnect puts it back.";

async function chooses(io: Prompter, question: string, byDefault: boolean): Promise<boolean> {
  const picked = await io.select!({
    intro: [question],
    options: [
      { label: "Add it", value: true, key: "y" },
      { label: "Skip", value: false, key: "n" },
    ],
    initial: byDefault ? 0 : 1,
  });
  return picked === true;
}

/**
 * Offered once Claude Code is connected. With no status line the default is yes; with one of your own the
 * default is to leave it, and `--yes` never touches it.
 */
export async function offerStatusLine(io: Prompter, env: CliEnv, yes: boolean): Promise<void> {
  try {
    const state = statusState(env.claudeSettingsPath);
    if (state === "ours") return;
    if (state === "none") {
      const q = "  Show a one-line Personify status in Claude Code?";
      if (!yes && !(await (io.select ? chooses(io, q, true) : says(io, `${q} [Enter = yes · n]`, true)))) {
        io.print("  Skipped. Later: personify statusline add");
        return;
      }
      addStatusLine(env.claudeSettingsPath, env.personifyDir);
      io.print(SET);
      return;
    }
    const q = "  You have a Claude Code status line already. Add Personify to the end of it?";
    if (yes || !(await (io.select ? chooses(io, q, false) : says(io, `${q} [y · Enter = skip]`, false)))) {
      io.print("  Your status line is unchanged. To add Personify to it later: personify statusline add");
      return;
    }
    addStatusLine(env.claudeSettingsPath, env.personifyDir);
    io.print(ADDED);
  } catch {
    io.print("  Skipped the status line: your Claude Code settings couldn't be read.");
  }
}

export function statusLineSetup(args: string[], env: CliEnv): { lines: string[]; code: number } {
  const [sub = ""] = args;
  if (args.length !== 1 || (sub !== "add" && sub !== "off")) return { lines: ["usage: personify statusline [add | off]"], code: 1 };
  try {
    if (sub === "off") {
      const r = removeStatusLine(env.claudeSettingsPath, env.personifyDir);
      return { lines: [r === "untouched" ? "  Personify isn't in your status line." : r === "restored" ? "  Your own status line is back." : "  Status line removed."], code: 0 };
    }
    const had = statusState(env.claudeSettingsPath);
    if (!addStatusLine(env.claudeSettingsPath, env.personifyDir)) return { lines: ["  Personify is already in your status line."], code: 0 };
    return { lines: [had === "theirs" ? ADDED : SET], code: 0 };
  } catch {
    return { lines: ["  Your Claude Code settings couldn't be read, so nothing was changed. Fix that file, then run: personify statusline add"], code: 1 };
  }
}
