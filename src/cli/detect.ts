/**
 * Step 1: detect which agents are installed, how many Claude Code transcripts exist, and which
 * git repos they belong to.
 *
 * COUNTS ONLY. Nothing is opened before the user consents (step 2): this step only lists
 * directory entries and stats paths. Repos are found from the transcript project directory
 * names (Claude Code names each one after the working directory it ran in), resolved against
 * the real filesystem and then to a git root. No transcript file is read here, so there is
 * nothing to audit-log yet.
 */
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { findTranscriptFiles } from "../ingest/claudeTranscripts.js";
import { tildify } from "../ingest/privacy/paths.js";
import type { CliEnv } from "./env.js";

export interface RepoInfo {
  /** Absolute git root (what includedRepos stores). */
  root: string;
  /** Display name. */
  name: string;
  transcripts: number;
}

export interface TranscriptRef {
  file: string;
  /** Git root of the project directory it lives in, if resolvable. */
  root?: string;
}

export interface Detection {
  agents: { claudeCode: boolean; cursor: boolean; codex: boolean };
  claudeTranscripts: number;
  repos: RepoInfo[];
  /** Transcripts whose project folder is not in a git repo, or no longer exists. Never ingested. */
  otherTranscripts: number;
  /** File list (names only, nothing opened); the scan uses it after consent. */
  transcripts: TranscriptRef[];
}

export function findGitRoot(dir: string): string | undefined {
  let cur = resolve(dir);
  const stop = parse(cur).root;
  for (;;) {
    if (existsSync(join(cur, ".git"))) return cur;
    if (cur === stop) return undefined;
    cur = dirname(cur);
  }
}

const sanitize = (s: string): string => s.replace(/[^A-Za-z0-9]/g, "-");

/**
 * Invert Claude Code's project-dir naming ("/Users/me/my-app" → "-Users-me-my-app") by walking
 * the real directory tree: at each level pick the entry whose sanitized name matches the next
 * run of tokens. Directory listings only.
 */
export function decodeProjectDir(name: string, root: string = "/"): string | undefined {
  if (!name.startsWith("-")) return undefined;
  const tokens = name.slice(1).split("-");
  const walk = (cur: string, i: number): string | undefined => {
    if (i >= tokens.length) return cur;
    let entries: string[];
    try {
      entries = readdirSync(cur);
    } catch {
      return undefined;
    }
    for (let k = tokens.length; k > i; k--) {
      const want = tokens.slice(i, k).join("-");
      for (const e of entries) {
        if (sanitize(e) !== want) continue;
        const found = walk(join(cur, e), k);
        if (found) return found;
      }
    }
    return undefined;
  };
  return walk(root, 0);
}

export async function detect(env: CliEnv): Promise<Detection> {
  const files = await findTranscriptFiles(env.claudeProjectsDir);
  const rootByDir = new Map<string, string | undefined>();
  const transcripts: TranscriptRef[] = [];
  const byRoot = new Map<string, number>();
  let other = 0;
  for (const file of files) {
    const dir = dirname(file);
    if (!rootByDir.has(dir)) {
      const cwd = decodeProjectDir(parse(dir).base, parse(dir).root);
      rootByDir.set(dir, cwd ? findGitRoot(cwd) : undefined);
    }
    const root = rootByDir.get(dir);
    transcripts.push(root ? { file, root } : { file });
    if (root) byRoot.set(root, (byRoot.get(root) ?? 0) + 1);
    else other++;
  }
  const repos = [...byRoot]
    .map(([root, n]) => ({ root, name: parse(root).base, transcripts: n }))
    .sort((a, b) => b.transcripts - a.transcripts || a.root.localeCompare(b.root));
  return {
    agents: {
      claudeCode: existsSync(env.claudeDir),
      cursor: existsSync(env.cursorDir),
      codex: existsSync(env.codexDir),
    },
    claudeTranscripts: files.length,
    repos,
    otherTranscripts: other,
    transcripts,
  };
}

export function renderDetection(d: Detection, env: CliEnv): string[] {
  const mark = (b: boolean): string => (b ? "found" : "not found");
  const lines = [
    "Step 1/7  Detect",
    "  (Counts only. No transcript has been opened; that only happens after you agree in step 2.)",
    `  Claude Code  ${mark(d.agents.claudeCode)}   ${d.claudeTranscripts} transcript${d.claudeTranscripts === 1 ? "" : "s"}`,
    `  Cursor       ${mark(d.agents.cursor)}   (hooks only; history is not read)`,
    `  Codex        ${mark(d.agents.codex)}   (hooks only; history is not read)`,
    `  Git repos with Claude Code history: ${d.repos.length}`,
  ];
  for (const r of d.repos.slice(0, 15)) lines.push(`    ${tildify(r.root, env.home).padEnd(48)} ${r.transcripts} transcript${r.transcripts === 1 ? "" : "s"}`);
  if (d.repos.length > 15) lines.push(`    ...and ${d.repos.length - 15} more`);
  if (d.otherTranscripts > 0) {
    lines.push(`  ${d.otherTranscripts} transcript(s) are outside a git repo (or their folder is gone) and will be skipped.`);
  }
  return lines;
}
