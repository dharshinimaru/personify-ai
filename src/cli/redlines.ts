/**
 * Step 4: red lines checklist. Red lines are always left to the user, never auto-answered.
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
  { label: "Deleting files", action: "delete_files", defaultOn: true },
  { label: "Force pushes", action: "force_push", defaultOn: true },
  { label: "Database migrations", action: "db_migration", defaultOn: true },
];

/** Cheap sanity check for a user-entered path glob. */
export function validGlob(g: string): boolean {
  // eslint-disable-next-line no-control-regex
  return g.length > 0 && g.length <= 200 && !/[\x00-\x1f\x7f]/.test(g);
}

export interface RedLineOptions {
  heading?: string;
  /** What is set now (a re-run keeps it). Omit for a first setup: every default is checked. */
  current?: RedLine[];
  /** Keep what is checked without asking (init --yes). */
  yes?: boolean;
}

export async function redLinesStep(io: Prompter, opts: RedLineOptions = {}): Promise<RedLine[]> {
  io.print(opts.heading ?? "Step 4 of 5 · Your red lines");
  const current = opts.current;
  const has = (a: ActionLine): boolean => !!current?.some((l) => l.kind === "action" && l.action === a);
  const checked = new Set(REDLINE_CHOICES.filter((c) => (current ? has(c.action) : c.defaultOn)).map((c) => c.action));
  io.print("  Personify never answers these for you:");
  io.print("  [x]  1. Credential access (keychain, ~/.ssh, .env, tokens)   always on, built in");
  // Protected paths already set are listed too, so they can be unchecked.
  const paths = (current ?? []).filter((l): l is Extract<RedLine, { kind: "path" }> => l.kind === "path");
  const checkedPaths = new Set(paths.map((l) => l.glob));
  const boxes = (): void => {
    REDLINE_CHOICES.forEach((c, i) => io.print(`  [${checked.has(c.action) ? "x" : " "}]  ${i + 2}. ${c.label}`));
    paths.forEach((l, i) => io.print(`  [${checkedPaths.has(l.glob) ? "x" : " "}]  ${i + 2 + REDLINE_CHOICES.length}. ${describeRedLine(l)}`));
  };
  boxes();
  // Lines set elsewhere (other actions) are kept.
  const kept = (current ?? []).filter((l) => l.kind === "action" && l.action !== "credential_access" && !REDLINE_CHOICES.some((c) => c.action === l.action));
  for (const l of kept) io.print(`  [x]     ${describeRedLine(l)}`);

  const max = REDLINE_CHOICES.length + paths.length + 1;
  while (!opts.yes) {
    const ans = await io.ask("Press Enter to keep these, or type numbers to check or uncheck (e.g. 3):");
    if (ans === "") break;
    const sel = /^[\d\s,-]+$/.test(ans) ? parseSelection(ans, max) : undefined;
    if (!sel) {
      io.print(`  Didn't understand that. Type numbers from 2 to ${max}, or press Enter.`);
      continue;
    }
    for (const i of sel) {
      const c = REDLINE_CHOICES[i - 1];
      const g = paths[i - 1 - REDLINE_CHOICES.length]?.glob;
      if (c && !checked.delete(c.action)) checked.add(c.action);
      else if (g && !checkedPaths.delete(g)) checkedPaths.add(g);
    }
    boxes();
  }

  const lines: RedLine[] = [
    ...REDLINE_CHOICES.filter((c) => checked.has(c.action)).map((c): RedLine => ({ kind: "action", action: c.action })),
    ...kept,
    ...paths.filter((l) => checkedPaths.has(l.glob)),
  ];
  if (!opts.yes && (await io.confirm("Add a protected path too?"))) {
    io.print("  One path per line (e.g. infra/** or db/schema.sql). An empty line finishes.");
    for (;;) {
      const g = await io.ask("  path:");
      if (!g) break;
      if (!validGlob(g)) {
        io.print("  That doesn't look like a path; skipped.");
        continue;
      }
      if (!lines.some((l) => l.kind === "path" && l.glob === g)) lines.push({ kind: "path", glob: g });
    }
  }
  const all = withCredentialLine(lines);
  io.print(`  Red lines: ${all.map(describeRedLine).join(", ")}.`);
  return all;
}

export function describeRedLine(l: RedLine): string {
  if (l.kind === "path") return `path ${l.glob}`;
  if (l.action === "credential_access") return "credential access (always on)";
  return l.action.replace(/_/g, " ");
}
