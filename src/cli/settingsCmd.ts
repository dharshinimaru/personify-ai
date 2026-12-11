/** `personify settings`: the few switches. `auto-on` decides whether a proven kind turns itself on. */
import { existsSync } from "node:fs";
import { openStore } from "../daemon/store.js";
import { autoOnEnabled, setAutoOn } from "../v3/autonomy.js";
import type { CliEnv } from "./env.js";

const SAYS = {
  on: "auto-on  on   Each kind turns on by itself once it has proven it matches you.",
  off: "auto-on  off  A proven kind waits for you: personify on <name>",
};

export function settingsCommand(args: string[], env: CliEnv): { code: number; lines: string[] } {
  const [name, value, ...more] = args;
  const usage = { code: 1, lines: ["usage: personify settings [auto-on on|off]"] };
  if (!existsSync(env.dbPath)) return { code: 1, lines: ["Nothing here yet. Run: personify init"] };
  if (name !== undefined && (name !== "auto-on" || (value !== "on" && value !== "off") || more.length)) return usage;
  const store = openStore(env.dbPath);
  try {
    if (value) setAutoOn(store, value === "on");
    return { code: 0, lines: [autoOnEnabled(store) ? SAYS.on : SAYS.off, ...(value ? [] : ["Change it: personify settings auto-on off"])] };
  } finally {
    store.close();
  }
}
