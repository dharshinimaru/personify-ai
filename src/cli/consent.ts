/**
 * Step 2: what is read, and which repos, on one screen. Nothing is read beyond the Step 1 directory
 * listing until the user chooses here, and only chosen repos ever enter the scan.
 */
import { tildify } from "../ingest/privacy/paths.js";
import type { RepoInfo } from "./detect.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";

export const STEP2 = "Step 2 of 5 · Choose what it learns from";

export function consentText(env: CliEnv): string[] {
  const p = (s: string): string => tildify(s, env.home);
  return [
    "  So far it has only counted your sessions. No file has been opened.",
    "",
    "  READS (only for the repos you choose)",
    `    - Claude Code transcripts in ${p(env.claudeProjectsDir)}, to find the moments`,
    "      you answered, corrected or approved your agent, and which files you changed",
    "      after it did (file paths and counts only).",
    "    - Each repo's .intentignore (and the global one) to skip anything you exclude.",
    "    - Only the permission lists in your Claude Code, Cursor and Codex settings.",
    "",
    "  KEEPS",
    "    - Short redacted records of your decisions, and rules (e.g. \"no new dependencies without asking\").",
    "    - Never raw code, never raw prompt text.",
    "",
    "  NEVER READS",
    "    - .env* files, credentials, keys, ~/.ssh, ~/.aws, auth files (e.g. ~/.codex/auth.json)",
    "    - shell history, browser data",
    "",
    "  LOCAL-ONLY",
    `    - Everything lives under ${p(env.personifyDir)}. The background service listens on 127.0.0.1 only.`,
    "    - Nothing is uploaded, to us or anyone. Redacted summaries are turned into rules by a",
    "      model running on this machine.",
    `    - Every file read and model call is logged at ${p(env.auditPath)}.`,
    "    - Undo anytime: `personify disconnect` (remove hooks) or `personify forget --all` (wipe everything).",
  ];
}

export interface ConsentResult {
  consented: boolean;
  includedRepos: string[];
}

/** Parses "1 3", "1,3", "1-3", "all", "none", "" → indexes (0-based), or undefined if invalid. */
export function parseSelection(input: string, max: number): number[] | undefined {
  const s = input.trim().toLowerCase();
  if (s === "" || s === "none" || s === "n") return [];
  if (s === "all" || s === "a") return Array.from({ length: max }, (_, i) => i);
  const out = new Set<number>();
  for (const tok of s.split(/[\s,]+/).filter(Boolean)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(tok);
    if (!m) return undefined;
    const lo = Number(m[1]);
    const hi = m[2] ? Number(m[2]) : lo;
    if (lo < 1 || hi > max || lo > hi) return undefined;
    for (let i = lo; i <= hi; i++) out.add(i - 1);
  }
  return [...out].sort((a, b) => a - b);
}

const CHOICES = [
  "    a        all listed (recommended)",
  "    numbers  only those, e.g. 1 3",
  "    n        none: learn nothing from the past, only from now on",
  "    q        quit: nothing is read or changed",
];

/** `yes` (init --yes) takes the recommended choice, after printing the same text. */
export async function consentStep(io: Prompter, repos: RepoInfo[], env: CliEnv, yes = false): Promise<ConsentResult> {
  const quit = (): ConsentResult => {
    io.print("  Stopped. Nothing was read and nothing was changed.");
    return { consented: false, includedRepos: [] };
  };
  io.print(STEP2);
  for (const l of consentText(env)) io.print(l);
  io.print();
  if (repos.length === 0) {
    io.print("  No git repos with Claude Code history were found, so there is nothing to learn from yet.");
    if (!yes && !(await io.confirm("  Continue, and learn from now on?"))) return quit();
    return { consented: true, includedRepos: [] };
  }
  io.print("  Repos with history:");
  repos.forEach((r, i) => io.print(`    ${String(i + 1).padStart(2)}. ${tildify(r.root, env.home)}  (${r.transcripts} session${r.transcripts === 1 ? "" : "s"})`));
  io.print();
  for (const l of CHOICES) io.print(l);
  io.print("  Choosing a or numbers means you agree to the reading described above.");
  const including = (roots: string[]): ConsentResult => {
    io.print(roots.length ? `  Learning from ${roots.length} repo${roots.length === 1 ? "" : "s"}.` : "  Learning from no repos. Nothing from your history will be read.");
    return { consented: true, includedRepos: roots };
  };
  if (yes) {
    io.print("  --yes: choosing a (all listed).");
    return including(repos.map((r) => r.root));
  }
  for (;;) {
    const ans = (await io.ask("Your choice [a / numbers / n / q]:")).toLowerCase();
    if (ans === "q" || (ans === "" && io.eof())) return quit();
    // Enter on its own chooses nothing, not even "none".
    const sel = ans === "" ? undefined : parseSelection(ans, repos.length);
    if (sel) return including(sel.map((i) => repos[i]!.root));
    io.print(ans === "" ? "  Nothing chosen yet. Type one of these:" : "  Didn't understand that. Type one of these:");
    for (const l of CHOICES) io.print(l);
  }
}
