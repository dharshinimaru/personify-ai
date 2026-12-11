/**
 * A command with everything of yours replaced by a placeholder. Every word that comes out is from the
 * fixed lists in schema.ts, so a branch, file, host or script name can't survive:
 * "git push --force origin acme-payments" → "git push --force <ref> <ref>".
 */
import { redactCommand } from "../daemon/normalize/redactCommand.js";
import { FLAGS, MAX_SHAPE_TOKENS, PROGRAMS, SUBCOMMANDS, SUBSUBCOMMANDS } from "./schema.js";

const programs: ReadonlySet<string> = new Set(PROGRAMS);
const flags: ReadonlySet<string> = new Set(FLAGS);
const has = (table: Record<string, readonly string[]>, key: string, word: string): boolean =>
  Object.prototype.hasOwnProperty.call(table, key) && table[key]!.includes(word);

/** git commands whose arguments name branches, remotes and commits. */
const TAKES_REFS = new Set(["branch", "checkout", "cherry-pick", "fetch", "merge", "pull", "push", "rebase", "reset", "revert", "switch", "tag"]);
/** Programs whose arguments are files. */
const TAKES_PATHS = new Set(["rm", "rmdir", "mv", "cp", "mkdir", "touch", "ls", "cd", "cat", "chmod", "chown", "unlink", "trash", "head", "tail"]);

function segment(text: string): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const program = programs.has(words[0]!) ? words[0]! : words[0] === "<redacted>" ? "<redacted>" : "<cmd>";
  const out = [program];
  let sub: string | undefined;
  /** How many of the tool's own verbs may still come. */
  let verbs = 2;
  for (const w of words.slice(1)) {
    if (w === "<redacted>") out.push(w);
    else if (w.startsWith("-")) out.push(flags.has(w) ? w : "<flag>");
    else if (verbs === 2 && has(SUBCOMMANDS, program, w)) {
      sub = w;
      verbs = 1;
      out.push(w);
    } else if (verbs === 1 && has(SUBSUBCOMMANDS, `${program} ${sub}`, w)) {
      verbs = 0;
      out.push(w);
    } else {
      verbs = 0;
      if (w.includes("://")) out.push("<arg>");
      else if (program === "git" && sub && TAKES_REFS.has(sub)) out.push("<ref>");
      else if (TAKES_PATHS.has(program) || /[/\\~]|\.[A-Za-z0-9]{1,8}$/.test(w)) out.push("<path>");
      else out.push("<arg>");
    }
  }
  return out;
}

export function commandShape(command: string): string | null {
  const red = redactCommand(command.replaceAll("<redacted>", "''")).command;
  const tokens = red
    .split(" ; ")
    .map(segment)
    .filter((s) => s.length)
    .flatMap((s, i) => (i ? [";", ...s] : s));
  return tokens.length ? tokens.slice(0, MAX_SHAPE_TOKENS).join(" ") : null;
}
