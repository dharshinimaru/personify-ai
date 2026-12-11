/**
 * `personify import-reviews --repo <owner/name> [--reviewer <login>] [--limit N] [--out <file>] [--yes]`
 *
 * Reads your pull request reviews with the GitHub CLI you already signed in to (`gh api`, GET only),
 * for a repo you included at init, and only after you say yes. Verdicts become labels for judging the
 * agent's changes; a comment you made on three or more pull requests becomes a proposed rule, off
 * until you confirm it. `--out` also writes every reviewer's records, for a team import.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { openStore, type Store } from "../daemon/store.js";
import { classify } from "../ingest/decisions.js";
import { createAuditLog } from "../ingest/privacy/audit.js";
import { candidateRules, reviewRecords, type ApiComment, type ApiFile, type ApiReview, type ReviewRecord } from "../ingest/reviews.js";
import { USER_ID } from "./init.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";
import { isForgotten } from "../engine/forgotten.js";

/** Runs `gh api` for one path and returns the parsed JSON. */
export type GhGet = (path: string) => unknown;

const SAFE_PATH = /^[A-Za-z0-9_.\-/]+(\?[A-Za-z0-9_=&]+)?$/;

export const ghGet: GhGet = (path) => {
  if (!SAFE_PATH.test(path)) throw new Error("refusing an unexpected API path");
  return JSON.parse(execFileSync("gh", ["api", "--method", "GET", path], { encoding: "utf8", timeout: 30_000, maxBuffer: 20 * 1024 * 1024 })) as unknown;
};

const DEFAULT_LIMIT = 100;
const USAGE = "usage: personify import-reviews --repo <owner/name> [--reviewer <login>] [--limit N] [--out <file>] [--yes]";

/** The folder of this repo among those included at init, found by name or by its git remote. */
function includedFolder(repo: string, included: string[], remoteOf: (root: string) => string): string | undefined {
  const name = repo.split("/")[1]!.toLowerCase();
  const root =
    included.find((r) => remoteOf(r).toLowerCase().replace(/\.git$/, "").endsWith(`/${repo.split("/")[1]!.toLowerCase()}`) && remoteOf(r).toLowerCase().includes(repo.toLowerCase())) ??
    included.find((r) => basename(r).toLowerCase() === name);
  return root ? basename(root) : undefined;
}

const gitRemote = (root: string): string => {
  try {
    return execFileSync("git", ["-C", root, "remote", "get-url", "origin"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

export function fetchReviews(get: GhGet, repo: string, limit: number): ReviewRecord[] {
  const pulls: { number: number }[] = [];
  for (let page = 1; pulls.length < limit && page <= 20; page++) {
    const got = get(`repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=${Math.min(100, limit)}&page=${page}`) as { number: number }[];
    if (!Array.isArray(got) || got.length === 0) break;
    pulls.push(...got);
    if (got.length < Math.min(100, limit)) break;
  }
  const out: ReviewRecord[] = [];
  for (const { number } of pulls.slice(0, limit)) {
    const reviews = get(`repos/${repo}/pulls/${number}/reviews?per_page=100`) as ApiReview[];
    if (!Array.isArray(reviews) || reviews.length === 0) continue;
    const comments = get(`repos/${repo}/pulls/${number}/comments?per_page=100`) as ApiComment[];
    const files = get(`repos/${repo}/pulls/${number}/files?per_page=100`) as ApiFile[];
    out.push(...reviewRecords(repo, number, reviews, Array.isArray(comments) ? comments : [], Array.isArray(files) ? files : []));
  }
  return out;
}

/** Your reviews -> labels and proposed rules. Running it again replaces, never duplicates. */
export function saveReviews(store: Store, repo: string, mine: ReviewRecord[], folder: string = repo.split("/")[1]!, now: () => Date = () => new Date()): { labels: number; rules: number } {
  for (const r of mine) {
    store.upsertLabel({
      id: `pr:${r.repo}#${r.pr}:${r.reviewer}:${r.submitted_at}`,
      source: "pr_review",
      kind: "work",
      ts: r.submitted_at || now().toISOString(),
      repo: folder,
      subject: `PR #${r.pr}: ${r.paths.length} file(s), +${r.additions}/-${r.deletions}`,
      files: r.paths,
      yes: r.verdict === "changes_requested",
    });
  }
  const existing = new Map(store.listRules().map((r) => [r.id, r]));
  let rules = 0;
  for (const c of candidateRules(mine)) {
    const id = createHash("sha1").update(`review-rule:${repo}:${c.text.toLowerCase()}`).digest("hex");
    if (existing.has(id) || isForgotten(store, { id, text: c.text, scope: { kind: "repo", repo: folder } })) continue;
    const type = classify(c.text);
    store.upsertRule({
      id,
      text: c.text,
      decisionType: type === "file_placement" ? "file_placement" : "scope",
      scope: { kind: "repo", repo: folder },
      timesSeen: c.prs.length,
      strength: "weak",
      lastSeen: now().toISOString(),
      sourceDecisionIds: c.prs.map((n) => `pr:${repo}#${n}`),
      confirmedByUser: false,
      active: false,
    });
    rules++;
  }
  return { labels: mine.length, rules };
}

export async function importReviewsCommand(args: string[], env: CliEnv, io: Prompter, get: GhGet = ghGet, remoteOf: (root: string) => string = gitRemote): Promise<number> {
  const value = (flag: string): string | undefined => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const repo = value("--repo");
  const limit = args.includes("--limit") ? Number(value("--limit")) : DEFAULT_LIMIT;
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.includes("..") || !Number.isInteger(limit) || limit < 1) {
    io.print(USAGE);
    return 1;
  }
  if (!existsSync(env.dbPath)) {
    io.print("Nothing learned yet. Run `personify init` first.");
    return 1;
  }
  const store = openStore(env.dbPath);
  try {
    const folder = includedFolder(repo, store.getSettings(USER_ID)?.includedRepos ?? [], remoteOf);
    if (!folder) {
      io.print(`${repo} is not one of the repos you included. Run \`personify init\` and include it first.`);
      return 1;
    }
    io.print(`This reads the last ${limit} closed pull requests of ${repo} from GitHub with your \`gh\` sign-in (read-only GET requests).`);
    io.print("It keeps verdicts, changed file paths, sizes and short redacted comments. No diffs or file contents are kept, and nothing is uploaded.");
    if (!args.includes("--yes") && !(await io.confirm("Read them?"))) {
      io.print("Nothing was read.");
      return 0;
    }
    const audit = createAuditLog({ path: env.auditPath });
    audit.logFileRead(`github:${repo}`, "import your pull request reviews");
    let reviewer = value("--reviewer");
    let all: ReviewRecord[];
    try {
      reviewer ??= (get("user") as { login?: string }).login;
      all = fetchReviews(get, repo, limit);
    } catch {
      io.print("GitHub could not be read. Check `gh auth status`, and that you can see this repo.");
      return 1;
    }
    const mine = all.filter((r) => r.reviewer === reviewer);
    const saved = saveReviews(store, repo, mine, folder);
    io.print(`Saved ${saved.labels} review verdict(s) by ${reviewer}: ${mine.filter((r) => r.verdict === "changes_requested").length} asked for changes.`);
    io.print(saved.rules ? `Proposed ${saved.rules} rule(s) from points you made 3+ times. They are off until you confirm: \`personify rules\`, then \`personify rules confirm <id>\`.` : "No point repeated 3+ times, so no new rules.");
    const out = value("--out");
    if (out) {
      writeFileSync(out, `${JSON.stringify({ repo, reviews: all }, null, 2)}\n`, { mode: 0o600 });
      io.print(`Wrote ${all.length} verdicts from every reviewer to ${out} (for a team import).`);
    }
    return 0;
  } finally {
    store.close();
  }
}
