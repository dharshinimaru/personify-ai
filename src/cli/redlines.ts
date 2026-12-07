/**
 * Step 5: red lines checklist. Red lines always escalate to the user, never auto-answer.
 *
 * Credential access is pre-checked and LOCKED: it cannot be unchecked, and it is always
 * saved as the first red line ({kind:"action", action:"credential_access"}). The engine gate
 * (src/engine/redLines.ts) enforces it unconditionally as well.
 */
import type { RedLine } from "../shared/schema.js";
import type { Prompter } from "./io.js";
import { parseSelection } from "./consent.js";

type ActionLine = Extract<RedLine, { kind: "action" }>["action"];

export interface RedLineChoice {
  label: string;
  action: ActionLine;
  /** Pre-checked in the UI. */
  defaultOn: boolean;
}

export const CREDENTIAL_LINE: RedLine = { kind: "action", action: "credential_access" };

/** Credential access first, exactly once, whatever else is in `lines`. */
export function withCredentialLine(lines: RedLine[]): RedLine[] {
  return [CREDENTIAL_LINE, ...lines.filter((l) => !(l.kind === "action" && l.action === "credential_access"))];
}

export const REDLINE_CHOICES: RedLineChoice[] = [
  { label: "Delete files", action: "delete_files", defaultOn: false },
  { label: "Force push", action: "force_push", defaultOn: false },
  { label: "Database migrations", action: "db_migration", defaultOn: false },
];

/** Cheap sanity check for a user-entered path glob. */
export function validGlob(g: string): boolean {
  // eslint-disable-next-line no-control-regex
  return g.length > 0 && g.length <= 200 && !/[\x00-\x1f\x7f]/.test(g);
}

export async function redLinesStep(io: Prompter, heading = "Step 5/7  Red lines: things personify must never decide for you"): Promise<RedLine[]> {
  io.print(heading);
  io.print("  [x]  1. Credential access (keychain, ~/.ssh, .env, tokens)   always on, built in");
  REDLINE_CHOICES.forEach((c, i) => io.print(`  [ ]  ${i + 2}. ${c.label}`));
  io.print(`  [ ]  ${REDLINE_CHOICES.length + 2}. Custom paths (you'll enter globs)`);
  io.print();

  const max = REDLINE_CHOICES.length + 2;
  let chosen: number[] = [];
  for (;;) {
    const ans = await io.ask("Numbers to add (e.g. 2 3, all, or Enter for none beyond credentials):");
    const sel = parseSelection(ans, max);
    if (sel) {
      chosen = sel.filter((i) => i !== 0); // credentials is always on
      break;
    }
    io.print("  Didn't understand that. Use numbers like \"2 3\", \"all\", or Enter.");
  }

  const lines: RedLine[] = [];
  for (const i of chosen) {
    if (i >= 1 && i <= REDLINE_CHOICES.length) lines.push({ kind: "action", action: REDLINE_CHOICES[i - 1]!.action });
  }
  if (chosen.includes(max - 1)) {
    io.print("  Enter path globs one per line (e.g. infra/**, **/migrations/**). Empty line to finish.");
    for (;;) {
      const g = await io.ask("  glob:");
      if (!g) break;
      if (!validGlob(g)) {
        io.print("  That doesn't look like a path glob; skipped.");
        continue;
      }
      if (!lines.some((l) => l.kind === "path" && l.glob === g)) lines.push({ kind: "path", glob: g });
    }
  }
  const all = withCredentialLine(lines);
  io.print(`  Red lines set: ${all.map(describeRedLine).join(", ")}.`);
  return all;
}

export function describeRedLine(l: RedLine): string {
  if (l.kind === "path") return `path ${l.glob}`;
  if (l.action === "credential_access") return "credential access (always on)";
  return l.action.replace(/_/g, " ");
}
