/**
 * Repo scoping for rule injection. Pure/fs-light; never throws.
 *
 *  - repoFromCwd: event cwd → git root → repo name (a subdirectory of a repo is that repo).
 *  - detectStacks: coarse toolchain detection from marker files at the git root.
 *  - ruleAppliesToRepo: a rule may be injected only if it is global-and-generic or scoped to this
 *    repo. The extractor's "global" cluster pools every repo, so a global rule can still be
 *    repo-specific; those are caught by (a) naming another known repo, (b) all of its source
 *    decisions coming from one other repo, (c) naming a toolchain this repo doesn't use.
 */
import * as fs from "node:fs";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Rule } from "../shared/schema.js";
import type { Store } from "../daemon/store.js";

export interface RepoInfo {
  /** Repo name (git root basename, else cwd basename, else the fallback). */
  repo?: string;
  /** Absolute git root, if found. */
  root?: string;
}

export function findGitRoot(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  try {
    let dir = resolve(cwd);
    for (let i = 0; i < 64; i++) {
      if (existsSync(join(dir, ".git"))) return dir; // dir, or file in a worktree
      const up = dirname(dir);
      if (up === dir) return undefined;
      dir = up;
    }
  } catch {
    /* fall through */
  }
  return undefined;
}

export function repoFromCwd(cwd: string | undefined, fallback?: string): RepoInfo {
  const root = findGitRoot(cwd);
  const repo = root ? basename(root) : cwd ? basename(cwd) || fallback : fallback;
  return { ...(repo ? { repo } : {}), ...(root ? { root } : {}) };
}

export type Stack = "node" | "python" | "swift" | "rust" | "go" | "docker" | "jvm" | "ruby";

const MARKERS: Array<[Stack, string[]]> = [
  ["node", ["package.json"]],
  ["python", ["pyproject.toml", "requirements.txt", "setup.py", "uv.lock", "Pipfile"]],
  ["swift", ["Package.swift", "project.yml"]],
  ["rust", ["Cargo.toml"]],
  ["go", ["go.mod"]],
  ["docker", ["Dockerfile", "docker-compose.yml", "compose.yaml"]],
  ["jvm", ["pom.xml", "build.gradle", "build.gradle.kts"]],
  ["ruby", ["Gemfile"]],
];

export function detectStacks(root: string | undefined): Set<Stack> {
  const out = new Set<Stack>();
  if (!root) return out;
  try {
    for (const [stack, files] of MARKERS) if (files.some((f) => existsSync(join(root, f)))) out.add(stack);
    // Xcode projects have a variable name.
    if (!out.has("swift")) {
      if (fs.readdirSync(root).some((n: string) => /\.(xcodeproj|xcworkspace)$/.test(n))) out.add("swift");
    }
  } catch {
    /* best effort */
  }
  return out;
}

const TOOL_STACK: Array<[RegExp, Stack]> = [
  [/\b(npm|npx|pnpm|yarn|bun|node(?:\.js)?|vitest|jest|package\.json|tsc)\b/i, "node"],
  [/\b(pip3?|pipx|uv(?: run)?|poetry|pytest|python3?)\b/i, "python"],
  [/\b(swift|swiftc|xcodebuild|xcrun|cocoapods|swiftui)\b/i, "swift"],
  [/\bcargo\b/i, "rust"],
  [/\bgo (?:test|build|mod)\b/i, "go"],
  [/\bdocker(?:-compose)?\b/i, "docker"],
  [/\b(gradle|maven|mvn)\b/i, "jvm"],
  [/\b(bundle|rake|rails)\b/i, "ruby"],
];

/** Stacks a rule text assumes. */
export function stacksMentioned(text: string): Stack[] {
  return TOOL_STACK.filter(([re]) => re.test(text)).map(([, s]) => s);
}

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Repo names the store knows about (rule scopes + decision contexts). */
export function knownRepos(store: Store, rules: Rule[]): Set<string> {
  const out = new Set<string>();
  for (const r of rules) {
    if (r.scope.kind === "repo" || r.scope.kind === "repo_phase") out.add(r.scope.repo);
  }
  try {
    for (const d of store.listDecisions()) if (d.context.repo) out.add(d.context.repo);
  } catch {
    /* optional */
  }
  return out;
}

export interface ScopeContext {
  repo?: string;
  stacks: Set<Stack>;
  known: Set<string>;
  /** Resolves a rule's source decisions to their repos (ids that can't be resolved are skipped). */
  sourceRepos: (r: Rule) => string[];
}

export function scopeContext(store: Store, rules: Rule[], info: RepoInfo): ScopeContext {
  return {
    ...(info.repo ? { repo: info.repo } : {}),
    stacks: detectStacks(info.root),
    known: knownRepos(store, rules),
    sourceRepos: (r) => {
      const out: string[] = [];
      for (const id of r.sourceDecisionIds.slice(0, 50)) {
        try {
          const repo = store.getDecision(id)?.context.repo;
          if (repo) out.push(repo);
        } catch {
          /* skip */
        }
      }
      return out;
    },
  };
}

export function ruleAppliesToRepo(r: Rule, ctx: ScopeContext): boolean {
  const { repo } = ctx;
  if (r.scope.kind === "repo" || r.scope.kind === "repo_phase") return repo !== undefined && r.scope.repo === repo;
  if (r.scope.kind !== "global") return false;
  const lower = repo?.toLowerCase();
  for (const k of ctx.known) {
    if (k.toLowerCase() === lower || k.length < 5) continue; // short names are too ambiguous to match in prose
    if (new RegExp(`(^|[^\\w-])${esc(k)}($|[^\\w-])`, "i").test(r.text)) return false; // names another repo
  }
  const srcs = ctx.sourceRepos(r);
  if (srcs.length > 0 && repo !== undefined && !srcs.includes(repo) && new Set(srcs).size === 1) return false; // one other repo's habit
  const mentioned = stacksMentioned(r.text);
  if (mentioned.length > 0 && !mentioned.some((s) => ctx.stacks.has(s))) return false; // toolchain this repo doesn't use
  return true;
}
