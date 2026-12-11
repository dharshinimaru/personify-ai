/**
 * Step 1: what it learns from. Nothing is read beyond the directory listing until the user chooses here,
 * and only chosen repos ever enter the scan. Enter takes the recommended choice (every repo listed);
 * closed input is never consent.
 */
import { tildify } from "../ingest/privacy/paths.js";
import type { RepoInfo } from "./detect.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";
import { plural } from "../ui/words.js";

export const STEP1 = "Step 1 of 3 · Learn from your past sessions";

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
    "    - Redacted summaries are turned into rules by a model running on this machine.",
    "    - Nothing is uploaded unless you say yes to sharing; see exactly what's sent with",
    "      `personify share --preview`.",
    `    - Every file read and model call is logged at ${p(env.auditPath)}.`,
    "    - Undo anytime: `personify disconnect` (disconnect your agents) or `personify forget --all` (wipe everything).",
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

/** `yes` (init --yes) takes the recommended choice, after printing everything that will be read. */
export async function consentStep(io: Prompter, repos: RepoInfo[], env: CliEnv, yes = false): Promise<ConsentResult> {
  const quit = (): ConsentResult => {
    io.print("  Stopped. Nothing was read and nothing was changed.");
    return { consented: false, includedRepos: [] };
  };
  const including = (roots: string[]): ConsentResult => {
    io.print(roots.length ? `  Learning from ${plural(roots.length, "repo")}.` : "  Starting fresh: nothing from your history will be read.");
    return { consented: true, includedRepos: roots };
  };
  io.print(STEP1);
  if (repos.length === 0) {
    io.print("  No past sessions in a git repo yet, so it starts fresh and learns as you work.");
    return { consented: true, includedRepos: [] };
  }
  const sessions = repos.reduce((n, r) => n + r.transcripts, 0);
  io.print(`  Found ${plural(sessions, "session")} in ${plural(repos.length, "repo")}. It keeps short notes of what you approved,`);
  io.print("  corrected or rejected. It never keeps code, and never opens keys or .env files.");
  const all = repos.map((r) => r.root);
  if (yes) {
    for (const l of consentText(env)) io.print(l);
    return including(all);
  }
  const which = repos.length === 1 ? "it" : `all ${repos.length}`;
  const label = (i: number): string => `${tildify(repos[i]!.root, env.home)}  (${plural(repos[i]!.transcripts, "session")})`;
  if (io.select) {
    for (;;) {
      const how = await io.select({
        intro: [`  Learn from ${which}?`],
        options: [
          { label: "Yes, learn from " + which, value: "all", key: "y" },
          { label: "Choose which", value: "choose", key: "c" },
          { label: "Start fresh", value: "none", key: "n" },
          { label: "What does it read?", value: "reads", key: "?" },
          { label: "Quit", value: "quit", key: "q" },
        ],
      });
      if (how === "all") return including(all);
      if (how === "none") return including([]);
      if (how === "reads") {
        for (const l of consentText(env)) io.print(l);
        continue;
      }
      if (how !== "choose") return quit();
      const picked = await io.selectMany!({ intro: ["  Which ones?"], options: repos.map((r, i) => ({ label: label(i), value: r.root })) });
      return picked ? including(picked) : quit();
    }
  }
  for (;;) {
    const ans = (await io.ask(`  Learn from ${which}? [Enter = yes · c = choose · n = start fresh · ? = what it reads]`)).toLowerCase();
    if (ans === "q" || (ans === "" && io.eof())) return quit();
    if (ans === "" || ans === "y" || ans === "yes") return including(all);
    if (ans === "n" || ans === "no") return including([]);
    if (ans === "?") {
      for (const l of consentText(env)) io.print(l);
      continue;
    }
    if (ans === "c") break;
    io.print("  Didn't understand that. Press Enter for yes, or type c, n or ? (q quits).");
  }
  repos.forEach((r, i) => io.print(`    ${String(i + 1).padStart(2)}. ${tildify(r.root, env.home)}  (${plural(r.transcripts, "session")})`));
  for (;;) {
    const ans = (await io.ask("  Which ones? e.g. 1 3  (all, none, or q to quit):")).toLowerCase();
    if (ans === "q" || (ans === "" && io.eof())) return quit();
    const sel = ans === "" ? undefined : parseSelection(ans, repos.length);
    if (sel) return including(sel.map((i) => repos[i]!.root));
    io.print("  Didn't understand that. Type numbers from the list, e.g. 1 3, or all, or none.");
  }
}
