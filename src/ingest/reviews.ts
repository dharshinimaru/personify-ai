/**
 * Pull request reviews as labels and candidate rules. The input is what GitHub's REST API returns;
 * what is kept is the verdict, the changed paths, sizes and short redacted comments. Diff hunks and
 * file contents are never read out of the responses.
 *
 * The record shape is also what the hosted team import takes (POST /v1/team/reviews).
 */
import { redactSummary } from "./decisions.js";

export interface ReviewRecord {
  repo: string;
  pr: number;
  reviewer: string;
  verdict: "approved" | "changes_requested";
  submitted_at: string;
  paths: string[];
  additions: number;
  deletions: number;
  comments: string[];
}

export interface ApiReview {
  id: number;
  state: string;
  body?: string | null;
  submitted_at?: string;
  user?: { login?: string } | null;
}

export interface ApiComment {
  pull_request_review_id?: number | null;
  body?: string | null;
  user?: { login?: string } | null;
}

export interface ApiFile {
  filename: string;
  additions?: number;
  deletions?: number;
}

const MAX_COMMENT = 160;
const MAX_PATHS = 50;

/** A comment as one short line, with suggestions, code and quotes removed. */
export function condense(body: string | null | undefined): string {
  const text = String(body ?? "")
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/^\s*>.*$/gm, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
  const line = redactSummary(text, MAX_COMMENT);
  return line.split(/\s+/).length >= 3 ? line : "";
}

/** One record per verdict. Plain "commented" reviews are not a verdict, but their words still count. */
export function reviewRecords(repo: string, pr: number, reviews: ApiReview[], comments: ApiComment[], files: ApiFile[]): ReviewRecord[] {
  const shape = {
    paths: files.map((f) => f.filename).slice(0, MAX_PATHS),
    additions: files.reduce((n, f) => n + (f.additions ?? 0), 0),
    deletions: files.reduce((n, f) => n + (f.deletions ?? 0), 0),
  };
  const byReviewer = new Map<string, ApiReview[]>();
  for (const r of reviews) {
    const login = r.user?.login;
    if (login) byReviewer.set(login, [...(byReviewer.get(login) ?? []), r]);
  }
  const out: ReviewRecord[] = [];
  for (const [reviewer, theirs] of byReviewer) {
    const said = [...theirs.map((r) => r.body), ...comments.filter((c) => c.user?.login === reviewer).map((c) => c.body)].map(condense).filter(Boolean);
    const verdicts = theirs.filter((r) => r.state === "APPROVED" || r.state === "CHANGES_REQUESTED").sort((a, b) => (a.submitted_at ?? "").localeCompare(b.submitted_at ?? ""));
    for (const [i, r] of verdicts.entries()) {
      out.push({
        repo, pr, reviewer,
        verdict: r.state === "APPROVED" ? "approved" : "changes_requested",
        submitted_at: r.submitted_at ?? "",
        ...shape,
        // The words go with the verdict that asked for changes, or the only one there is.
        comments: i === verdicts.findIndex((v) => v.state === "CHANGES_REQUESTED") || (i === 0 && !verdicts.some((v) => v.state === "CHANGES_REQUESTED")) ? said : [],
      });
    }
  }
  return out;
}

const STOP = new Set(["the", "a", "an", "this", "that", "these", "to", "of", "in", "on", "is", "are", "be", "it", "we", "you", "i", "and", "or", "for", "with", "here", "please", "can", "could", "should", "would", "let", "lets", "s", "nit"]);
const words = (s: string): Set<string> => new Set(s.toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w && !STOP.has(w)));

function alike(a: Set<string>, b: Set<string>): boolean {
  if (!a.size || !b.size) return false;
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n / (a.size + b.size - n) >= 0.5;
}

export const MIN_REPEATS = 3;

export interface CandidateRule {
  text: string;
  /** Pull requests that made the point. */
  prs: number[];
}

/** A point made on three or more pull requests, in the shortest words it was made. */
export function candidateRules(records: ReviewRecord[]): CandidateRule[] {
  const groups: { seed: Set<string>; texts: string[]; prs: Set<number> }[] = [];
  for (const r of records) {
    for (const c of r.comments) {
      const w = words(c);
      let g = groups.find((x) => alike(x.seed, w));
      if (!g) groups.push((g = { seed: w, texts: [], prs: new Set() }));
      g.texts.push(c);
      g.prs.add(r.pr);
    }
  }
  return groups
    .filter((g) => g.prs.size >= MIN_REPEATS)
    .map((g) => ({ text: [...g.texts].sort((a, b) => a.length - b.length)[0]!, prs: [...g.prs].sort((a, b) => a - b) }));
}
