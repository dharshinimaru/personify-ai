import { basename } from "node:path";

/**
 * Privacy: shell commands are never stored verbatim. This keeps only the
 * structure the gate needs for red-line checks (tool name, subcommand, flag
 * names, plain path-like args) and drops everything that could be a secret or
 * code: env assignments, quoted strings, heredocs, substitutions, flag values,
 * and secret-shaped tokens. Never throws.
 */

const MAX_TOTAL = 200;
const MAX_SEGMENTS = 5;
const MAX_ARGS_PER_SEGMENT = 8;
const REDACTED = "<redacted>";

/** Tools whose plain-word args (subcommands, branch/package names) are safe to keep. */
export const KNOWN_TOOLS = new Set([
  "git", "npm", "npx", "pnpm", "yarn", "bun", "pip", "pip3", "pipx", "uv", "poetry",
  "cargo", "go", "rm", "rmdir", "mv", "cp", "mkdir", "touch", "ls", "cd", "docker",
  "docker-compose", "kubectl", "helm", "terraform", "make", "gh", "brew", "apt", "apt-get",
  "prisma", "drizzle-kit", "knex", "sequelize", "alembic", "rake", "rails", "flyway",
  "vitest", "jest", "tsc", "eslint", "prettier", "node", "deno", "python", "python3",
  "ruby", "bundle", "gem", "composer", "dotnet", "mvn", "gradle", "unlink", "trash",
]);

/** Subcommands after which remaining args may carry credentials. */
const SENSITIVE_SUBCOMMANDS = new Set([
  "config", "login", "logout", "auth", "secret", "secrets", "set", "env", "credential",
  "credentials", "token", "tokens", "passwd", "password", "adduser", "add-user",
]);

/** Single-dash flags whose following word is a value (potentially secret). */
const VALUE_SHORT_FLAGS = new Set("pPuUHdecmwkbAFE".split(""));
/** Long flag names whose following word is a value (potentially secret). */
const VALUE_LONG_FLAG = /(key|secret|token|pass|pwd|auth|cred|cookie|header|user|data|bearer|eval|command|message|url|host|body|form|cert)/i;

const SECRET_PREFIX =
  /^(sk-|pk-|rk-|ghp_|gho_|ghs_|ghu_|ghr_|github_pat_|AKIA|ASIA|xox[abprs]-|eyJ|glpat-|npm_|Bearer)/i;

function looksSecret(tok: string): boolean {
  if (SECRET_PREFIX.test(tok)) return true;
  for (const part of tok.split("/")) {
    if (part.length >= 32) return true;
    if (part.length >= 20 && /^[A-Za-z0-9+_=-]+$/.test(part) && (/\d/.test(part) || /^[0-9a-f]+$/i.test(part))) {
      return true;
    }
  }
  return /:\/\/[^/\s]*@/.test(tok);
}

/** A token is a raw word (kept text) or null when it contained quotes/substitution (dropped). */
type Tok = string | null;
interface Segment {
  toks: Tok[];
  redacted: boolean;
}

function isSep(c: string): boolean {
  return c === ";" || c === "|" || c === "&" || c === "\n" || c === "\r";
}

function tokenize(input: string): Segment[] {
  // Everything from the first heredoc operator onward is dropped.
  let heredoc = false;
  const hd = input.indexOf("<<");
  const src = hd >= 0 ? ((heredoc = true), input.slice(0, hd)) : input;

  const segs: Segment[] = [];
  let toks: Tok[] = [];
  let cur = "";
  let curDropped = false;
  let inTok = false;
  let redacted = false;

  const endTok = () => {
    if (inTok) toks.push(curDropped ? null : cur);
    cur = "";
    curDropped = false;
    inTok = false;
  };
  const endSeg = () => {
    endTok();
    if (toks.length > 0 || redacted) segs.push({ toks, redacted });
    toks = [];
    redacted = false;
  };

  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "\\") {
      inTok = true;
      cur += src[i + 1] ?? "";
      i += 2;
    } else if (c === "'" || c === '"') {
      inTok = true;
      curDropped = true;
      redacted = true;
      i++;
      while (i < src.length && src[i] !== c) {
        if (c === '"' && src[i] === "\\") i++;
        i++;
      }
      i++;
    } else if (c === "`") {
      inTok = true;
      curDropped = true;
      redacted = true;
      const end = src.indexOf("`", i + 1);
      i = end < 0 ? src.length : end + 1;
    } else if (c === "$" && src[i + 1] === "(") {
      inTok = true;
      curDropped = true;
      redacted = true;
      let depth = 0;
      while (i < src.length) {
        if (src[i] === "(") depth++;
        else if (src[i] === ")" && --depth === 0) break;
        i++;
      }
      i++;
    } else if (c === "&" && (src[i - 1] === ">" || src[i + 1] === ">")) {
      // Redirection like 2>&1 or &>file: part of the token, not a separator.
      inTok = true;
      cur += c;
      i++;
    } else if (isSep(c)) {
      endSeg();
      i++;
    } else if (c === " " || c === "\t") {
      endTok();
      i++;
    } else {
      inTok = true;
      cur += c;
      i++;
    }
  }
  endSeg();
  if (heredoc && segs.length > 0) segs[segs.length - 1]!.redacted = true;
  else if (heredoc) segs.push({ toks: [], redacted: true });
  return segs;
}

function isPathLike(tok: string): boolean {
  if (tok.length > 60 || !/^[\w.\/~@+-]+$/.test(tok)) return false;
  if (tok.includes("@") && !tok.startsWith("@")) return false;
  return tok.includes("/") || /\.\w{1,6}$/.test(tok);
}

function isPlainWord(tok: string): boolean {
  if (/^bearer$/i.test(tok)) return false;
  // Mixed letters+digits of password length are not subcommands or package names.
  if (tok.length >= 8 && /\d/.test(tok) && /[A-Za-z]/.test(tok)) return false;
  return tok.length <= 40 && /^[A-Za-z][\w.+-]*$/.test(tok);
}

function redactSegment(seg: Segment): string {
  const toks = seg.toks;
  let redacted = seg.redacted;
  let i = 0;
  // Leading env assignments (X=...) dropped entirely.
  while (i < toks.length && (toks[i] === null || /^[A-Za-z_]\w*=/.test(toks[i]!))) {
    if (toks[i] === null) break;
    i++;
    redacted = true;
  }
  const first = toks[i];
  const out: string[] = [];
  if (first === undefined || first === null) {
    return redacted ? REDACTED : "";
  }
  const argv0 = basename(first);
  if (!/^[\w.+-]+$/.test(argv0) || looksSecret(argv0)) return REDACTED;
  out.push(argv0);
  const known = KNOWN_TOOLS.has(argv0);

  let skipNext = false;
  let sensitive = false;
  let args = 0;
  let sawSub = false;
  for (let j = i + 1; j < toks.length; j++) {
    const t = toks[j];
    if (t === undefined) break;
    if (t === null) {
      redacted = true;
      skipNext = false;
      continue;
    }
    // Redirections: drop operator and (if detached) its target.
    if (/^\d*(>>?|<|&>)/.test(t)) {
      if (/^\d*(>>?|<|&>)$/.test(t)) j++;
      continue;
    }
    if (t.startsWith("-")) {
      const long = t.startsWith("--");
      const name = t.split("=")[0]!;
      const hasValue = t.includes("=");
      if (long) {
        if (!/^--[A-Za-z][\w-]*$/.test(name) || looksSecret(name)) {
          redacted = true;
          continue;
        }
        out.push(name);
        if (hasValue) redacted = true;
        else if (VALUE_LONG_FLAG.test(name)) skipNext = true;
      } else {
        if (!/^-[A-Za-z]/.test(name)) continue;
        const chars = name.slice(1);
        if (chars.length <= 3 && /^[A-Za-z]+$/.test(chars) && !hasValue) {
          out.push(name);
          if (chars.length === 1 && VALUE_SHORT_FLAGS.has(chars)) skipNext = true;
        } else {
          // Attached value (e.g. -phunter2) or odd shape: keep only the flag letter.
          out.push(name.slice(0, 2));
          redacted = true;
        }
      }
      continue;
    }
    if (skipNext) {
      skipNext = false;
      redacted = true;
      continue;
    }
    if (/^bearer$/i.test(t)) {
      skipNext = true;
      redacted = true;
      continue;
    }
    if (sensitive || args >= MAX_ARGS_PER_SEGMENT || looksSecret(t)) {
      redacted = true;
      continue;
    }
    if (isPathLike(t)) {
      out.push(t);
      args++;
    } else if (known && isPlainWord(t)) {
      if (!sawSub && SENSITIVE_SUBCOMMANDS.has(t.toLowerCase())) sensitive = true;
      sawSub = true;
      out.push(t);
      args++;
    }
  }
  if (redacted) out.push(REDACTED);
  return out.join(" ");
}

export function redactCommand(cmd: string): { command: string; truncated: boolean } {
  try {
    if (typeof cmd !== "string") return { command: REDACTED, truncated: true };
    const segs = tokenize(cmd);
    const parts = segs.slice(0, MAX_SEGMENTS).map(redactSegment).filter((s) => s.length > 0);
    let truncated = segs.length > MAX_SEGMENTS;
    let command = parts.join(" ; ");
    if (command.length > MAX_TOTAL) {
      command = command.slice(0, MAX_TOTAL);
      truncated = true;
    }
    return { command, truncated };
  } catch {
    return { command: REDACTED, truncated: true };
  }
}

const SHELL_TOOLS = new Set(["Bash", "Shell"]);

/**
 * Sanitize a free-text `description` field. Dropped entirely for shell tools;
 * for others kept only if short and free of secret-shaped words. Never throws.
 */
export function scrubDescription(toolName: string, v: unknown): string | undefined {
  try {
    if (typeof v !== "string" || SHELL_TOOLS.has(toolName)) return undefined;
    if (v.length > 100) return undefined;
    const words = v.split(/\s+/);
    if (words.some((w) => looksSecret(w) || /^bearer$/i.test(w))) return undefined;
    return v;
  } catch {
    return undefined;
  }
}
