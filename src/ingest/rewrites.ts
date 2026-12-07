/**
 * The user's own edits: a file they changed right after the agent edited it. The richest correction
 * there is, kept as paths and counts only. No content is ever read or stored.
 */
import { dirname, extname, isAbsolute, relative } from "node:path";
import type { Decision, DecisionType } from "../shared/schema.js";
import { isForbiddenPath } from "./privacy/forbidden.js";

export const REWRITTEN = "rewritten";
/** Rewrites of the same kind (same folder and extension) before a rule is proposed. */
export const MIN_REWRITES_FOR_RULE = 3;

const MANIFEST = /(^|\/)(package\.json|requirements[\w-]*\.txt|pyproject\.toml|Cargo\.toml|go\.mod|Gemfile|Package\.swift|Podfile)$/;

export const isRewrite = (d: Pick<Decision, "signal" | "chosen">): boolean => d.signal === "edit" && d.chosen === REWRITTEN;

/** Repo-relative path, or undefined for anything outside the repo or on the never-read list. */
export function rewrittenPath(file: string, cwd: string): string | undefined {
  const rel = isAbsolute(file) ? relative(cwd || "/", file) : file;
  if (!cwd || !rel || rel.startsWith("..") || isAbsolute(rel) || isForbiddenPath(file).forbidden) return undefined;
  return rel;
}

export const rewriteCategory = (tool: string, path: string): DecisionType => (MANIFEST.test(path) ? "library_choice" : tool === "Write" ? "file_placement" : "scope");

/** "Edit: src/api/orders.ts" -> "src/api/orders.ts" */
export const pathOfProposed = (proposed: string): string => proposed.slice(proposed.indexOf(": ") + 2);

/** "src/api/orders.ts" -> "src/api/*.ts": what counts as the same kind of rewrite. */
export function pathPattern(path: string): string {
  const dir = dirname(path);
  const name = `*${extname(path)}`;
  return dir === "." ? name : `${dir}/${name}`;
}

/** Past rewrites of this file, optionally only those before `before`. */
export function rewritesOf(decisions: Decision[], repo: string | undefined, path: string, before?: string): Decision[] {
  return decisions.filter(
    (d) => isRewrite(d) && d.context.repo === repo && !!d.proposed && pathOfProposed(d.proposed) === path && (before === undefined || d.timestamp < before),
  );
}

export const rewriteNote = (path: string, n: number): string => `rewrote the agent's edits to ${path} ${n} times`;
