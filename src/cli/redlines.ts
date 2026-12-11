/**
 * Red lines, changed in words ("remove migrations", "add path infra/**"). Red lines are always left to the user, never auto-answered.
 *
 * Credential access is on and LOCKED: it cannot be removed, and it is always
 * saved as the first red line ({kind:"action", action:"credential_access"}). The engine gate
 * (src/engine/redLines.ts) enforces it unconditionally as well.
 */
import { wrapText } from "../ui/style.js";
import type { RedLine } from "../shared/schema.js";
import type { Prompter } from "./io.js";

type ActionLine = Extract<RedLine, { kind: "action" }>["action"];

export interface RedLineChoice {
  label: string;
  action: ActionLine;
  /** Recommended. */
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
  /** What is set now (a re-run keeps it). Omit for a first setup: the recommended ones. */
  current?: RedLine[];
  /** Keep them without asking (init --yes). */
  yes?: boolean;
}

const NAMES: Record<ActionLine, { label: string; short: string; says: RegExp }> = {
  credential_access: { label: "Credentials", short: "Credentials", says: /^(credentials?( access)?|keys|secrets)$/ },
  delete_files: { label: "Deleting files", short: "Deleting files", says: /^(delet(e|es|ing)( files?)?|files?|file deletion|deletion)$/ },
  force_push: { label: "Force push", short: "Force push", says: /^(force[ -]?push(es|ing)?|push)$/ },
  db_migration: { label: "Database migrations", short: "Migrations", says: /^((database|db) )?migrations?$/ },
  rewrite_history: { label: "Rewriting git history", short: "Rewriting history", says: /^(rewrit(e|ing) (git )?history|history( rewrites?)?)$/ },
  add_dependency: { label: "New dependencies", short: "New dependencies", says: /^((new |adding )?(dependenc(y|ies)|packages?|librar(y|ies)))$/ },
};

/** "Credentials (always) · Deleting files · path infra/**". */
/** A list printed in full, wrapped to 80 columns. */
const say = (io: Pick<Prompter, "print">, text: string): void => {
  // "path x" stays on one line.
  for (const line of wrapText(text.replaceAll("path ", "path\u0000"), "  ")) io.print(line.replaceAll("\u0000", " "));
};

export const redLineList = (lines: RedLine[]): string =>
  withCredentialLine(lines).map((l) => (l.kind === "path" ? `path ${l.glob}` : l.action === "credential_access" ? "Credentials (always)" : NAMES[l.action].label)).join(" · ");

export const redLineSummary = (lines: RedLine[]): string => withCredentialLine(lines).map((l) => (l.kind === "path" ? `path ${l.glob}` : NAMES[l.action].short)).join(", ");

const HINT = '"remove migrations", "add path infra/**"';

/**
 * "remove migrations, add path infra/**" applied to the current lines. Adding what is already there or
 * removing what isn't changes nothing, so saying something twice can never switch it off. All or nothing.
 */
export function editRedLines(lines: RedLine[], text: string): { lines: RedLine[] } | { error: string } {
  let out = withCredentialLine(lines);
  for (const part of text.split(/\s*(?:,|;|\band\b)\s*/i).map((p) => p.trim()).filter(Boolean)) {
    const m = /^(add|remove)\s+(.+)$/i.exec(part);
    const bad = { error: `Didn't understand "${part.slice(0, 60)}". Type e.g. ${HINT}, or press Enter.` };
    if (!m) return bad;
    const add = m[1]!.toLowerCase() === "add";
    const rest = m[2]!.trim();
    const path = /^path\s+(\S+)$/i.exec(rest)?.[1] ?? (!add && out.some((l) => l.kind === "path" && l.glob === rest) ? rest : undefined);
    if (path !== undefined) {
      if (!validGlob(path)) return bad;
      const has = out.some((l) => l.kind === "path" && l.glob === path);
      if (add && !has) out = [...out, { kind: "path", glob: path }];
      else if (!add && !has) return { error: `There's no protected path "${path}".` };
      else if (!add) out = out.filter((l) => !(l.kind === "path" && l.glob === path));
      continue;
    }
    const action = (Object.keys(NAMES) as ActionLine[]).find((a) => NAMES[a].says.test(rest.toLowerCase().replace(/\s+/g, " ")));
    if (!action) return bad;
    if (action === "credential_access") {
      if (!add) return { error: "Credentials are always yours: that one can't be removed." };
      continue;
    }
    const has = out.some((l) => l.kind === "action" && l.action === action);
    if (add && !has) out = [...out, { kind: "action", action }];
    if (!add) out = out.filter((l) => !(l.kind === "action" && l.action === action));
  }
  return { lines: out };
}

export async function redLinesStep(io: Prompter, opts: RedLineOptions = {}): Promise<RedLine[]> {
  io.print(opts.heading ?? "Step 2 of 3 · What it will never decide for you");
  let lines = withCredentialLine(opts.current ?? REDLINE_CHOICES.filter((c) => c.defaultOn).map((c): RedLine => ({ kind: "action", action: c.action })));
  say(io, redLineList(lines));
  let edit = !opts.yes;
  if (edit && io.select) {
    const how = await io.select({
      options: [
        { label: "Keep these", value: "keep", key: "y" },
        { label: "Edit", value: "edit", key: "e" },
      ],
    });
    edit = how === "edit";
  }
  if (edit) io.print(`  Enter to ${io.select ? "save" : "keep"} · or type e.g. ${HINT}`);
  while (edit) {
    const ans = await io.ask("  >");
    if (ans === "") break;
    const r = editRedLines(lines, ans);
    if ("error" in r) {
      io.print(`  ${r.error}`);
      continue;
    }
    lines = r.lines;
    say(io, `Now: ${redLineList(lines)}`);
    io.print("  Enter to save, or keep typing.");
  }
  say(io, `Saved: ${redLineSummary(lines)}`);
  return lines;
}

export function describeRedLine(l: RedLine): string {
  if (l.kind === "path") return `path ${l.glob}`;
  if (l.action === "credential_access") return "credential access (always on)";
  return l.action.replace(/_/g, " ");
}
