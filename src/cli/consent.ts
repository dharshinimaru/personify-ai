/**
 * Step 2: consent screen + repo checklist. Nothing is read beyond the Step 1 directory/header
 * listing until the user says yes here, and only checked repos ever enter the scan.
 */
import { tildify } from "../ingest/privacy/paths.js";
import type { RepoInfo } from "./detect.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";

export function consentText(env: CliEnv): string[] {
  const p = (s: string): string => tildify(s, env.home);
  return [
    "Step 2/7  What personify reads, and what it never reads",
    "",
    "  ALREADY DONE (step 1): counted transcript files and matched their folder names to git repos.",
    "  No transcript has been opened. Nothing is opened until you agree here.",
    "",
    "  READS (only for the repos you check below)",
    `    - Claude Code transcripts in ${p(env.claudeProjectsDir)}, to find the moments`,
    "      you answered, corrected, or approved your agent.",
    "    - Each repo's .intentignore (and the global one) to skip anything you exclude.",
    "    - Only the permission lists in your Claude Code, Cursor and Codex settings, to start from",
    "      what you already let your agents do and what you want to be asked about.",
    "",
    "  KEEPS",
    "    - Short, redacted Decision records and Rules (e.g. \"no new dependencies without asking\").",
    "    - Never raw code, never raw prompt text.",
    "",
    "  NEVER READS",
    "    - .env* files, credentials, keys, ~/.ssh, ~/.aws, auth files (e.g. ~/.codex/auth.json)",
    "    - shell history, browser data",
    "",
    "  LOCAL-ONLY",
    `    - Everything lives under ${p(env.personifyDir)}. The daemon binds to 127.0.0.1 only.`,
    "    - Nothing is uploaded, to us or anyone. Short redacted decision summaries are turned into",
    "      rules by a model running on this machine (Ollama or similar). No local model = no rules",
    "      learned yet; hooks and shadow logging still work.",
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

export async function consentStep(io: Prompter, repos: RepoInfo[], env: CliEnv): Promise<ConsentResult> {
  for (const l of consentText(env)) io.print(l);
  io.print();
  if (!(await io.confirm("Do you agree to the above?"))) {
    io.print("No problem. Nothing was read and nothing was changed.");
    return { consented: false, includedRepos: [] };
  }
  if (repos.length === 0) {
    io.print("No git repos with Claude Code history were found, so there is nothing to learn from yet.");
    return { consented: true, includedRepos: [] };
  }
  io.print();
  io.print("Which repos may personify learn from? Nothing is included unless you pick it.");
  repos.forEach((r, i) =>
    io.print(`  [ ] ${String(i + 1).padStart(2)}. ${tildify(r.root, env.home)}  (${r.transcripts} transcript${r.transcripts === 1 ? "" : "s"})`),
  );
  for (;;) {
    const ans = await io.ask("Numbers to include (e.g. 1 3, 2-4, all, or Enter for none):");
    const sel = parseSelection(ans, repos.length);
    if (!sel) {
      io.print("  Didn't understand that. Use numbers like \"1 3\" or \"2-4\", \"all\", or Enter for none.");
      continue;
    }
    const included = sel.map((i) => repos[i]!.root);
    io.print(included.length ? `  Including ${included.length} repo${included.length === 1 ? "" : "s"}.` : "  Including no repos.");
    return { consented: true, includedRepos: included };
  }
}
