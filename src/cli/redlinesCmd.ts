/**
 * `personify redlines`: show the red lines, and change them with the same choices as init step 5
 * (including custom path globs), without re-running init. Credential access stays locked on.
 * The daemon reads settings per decision, so a change applies without a restart.
 */
import { existsSync } from "node:fs";
import { openStore } from "../daemon/store.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";
import { describeRedLine, redLinesStep, withCredentialLine } from "./redlines.js";
import { USER_ID } from "./init.js";

export async function redlinesCommand(env: CliEnv, io: Prompter): Promise<{ code: number }> {
  if (!existsSync(env.dbPath)) {
    io.print("  Nothing set up yet. Run `personify init` first.");
    return { code: 1 };
  }
  const store = openStore(env.dbPath);
  try {
    const settings = store.getSettings(USER_ID);
    if (!settings) {
      io.print("  Nothing set up yet. Run `personify init` first.");
      return { code: 1 };
    }
    io.print("personify redlines");
    io.print();
    io.print("  Current red lines (always escalate to you, never auto-answered):");
    for (const l of withCredentialLine(settings.redLines)) io.print(`    - ${describeRedLine(l)}`);
    io.print();
    if (!(await io.confirm("Change them?"))) return { code: 0 };
    io.print();
    const redLines = await redLinesStep(io, "Red lines: things personify must never decide for you");
    store.saveSettings({ ...settings, redLines: withCredentialLine(redLines) });
    io.print("  Saved. Takes effect on the next decision; no restart needed.");
    return { code: 0 };
  } finally {
    store.close();
  }
}
