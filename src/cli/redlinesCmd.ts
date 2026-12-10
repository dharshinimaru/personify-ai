/**
 * `personify redlines`: show the red lines, and change them with the same choices as `init` step 2
 * (including custom path globs), without re-running init. Credential access stays locked on.
 * The daemon reads settings per decision, so a change applies without a restart.
 */
import { existsSync } from "node:fs";
import { openStore } from "../daemon/store.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";
import { redLinesStep, withCredentialLine } from "./redlines.js";
import { USER_ID } from "./init.js";

export async function redlinesCommand(env: CliEnv, io: Prompter): Promise<{ code: number }> {
  if (!existsSync(env.dbPath)) {
    io.print("  Nothing set up yet. Run: personify init");
    return { code: 1 };
  }
  const store = openStore(env.dbPath);
  try {
    const settings = store.getSettings(USER_ID);
    if (!settings) {
      io.print("  Nothing set up yet. Run: personify init");
      return { code: 1 };
    }
    const before = withCredentialLine(settings.redLines);
    const redLines = await redLinesStep(io, { heading: "Red lines: what Personify will never decide for you", current: before });
    if (JSON.stringify(redLines) !== JSON.stringify(before)) {
      store.saveSettings({ ...settings, redLines: withCredentialLine(redLines) });
      io.print("  It applies from your agent's next step.");
    }
    return { code: 0 };
  } finally {
    store.close();
  }
}
