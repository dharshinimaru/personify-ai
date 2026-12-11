/**
 * Credential red line: ALWAYS escalate keychain/credential access. Pure.
 *
 * What counts is what the action opens, reads, exports or sends: the path a file tool is given, the
 * arguments and redirections of a shell command, the file a script opens, a keychain command, a dump of
 * the environment. Words in file contents being written, commit messages, search patterns and other
 * text do not count.
 *
 * NOTE for the shared-contract owner: the shared RedLine type has no credential kind. A
 * `{ kind: "action", action: "credential_access" }` variant should be proposed; src/shared is
 * untouched here.
 */

import { underTemp } from "./tempPaths.js";

export interface CredentialRule {
  name: string;
  /** Tested against one path, or, for the two command rules, against a command name. */
  pattern: RegExp;
}

export const DEFAULT_CREDENTIAL_RULES: CredentialRule[] = [
  { name: "keychain_command", pattern: /^(?:find-(?:generic|internet)-password|find-certificate|find-identity|dump-keychain|unlock-keychain|delete-(?:generic|internet)-password|delete-keychain|delete-certificate|delete-identity)$/i },
  { name: "ssh_dir", pattern: /(?:^|\/)\.ssh(?:\/|$)/i },
  { name: "private_key_file", pattern: /(?:^|\/)(?:id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|[\w.*-]*[\w*-]\.(?:pem|p12|pfx|key))$/i },
  { name: "aws_credentials", pattern: /(?:^|\/)\.aws(?:\/|$)/i },
  { name: "netrc", pattern: /(?:^|\/)\.netrc$/i },
  { name: "npmrc", pattern: /(?:^|\/)\.npmrc$/i },
  { name: "env_file", pattern: /(?:^|\/)\.env(?:\.[\w*-]+)*\*?$/i },
  { name: "credentials_json", pattern: /(?:^|\/)credentials\.json$/i },
  { name: "auth_json", pattern: /(?:^|\/)auth\.json$/i },
  { name: "gh_hosts", pattern: /(?:^|\/)\.config\/gh\/hosts\.yml$|^hosts\.yml$/i },
  { name: "docker_config", pattern: /(?:^|\/)\.docker\/config\.json$/i },
  // personify's own data dir: holds the user's Anthropic key and decision history
  { name: "personify_dir", pattern: /(?:^|\/)\.personify(?:\/|$)/i },
  { name: "env_dump", pattern: /^(?:env|printenv|export|set|declare|typeset)$/ },
];

/** What an action touches: paths, and the command rules it trips. */
interface Touched {
  paths: string[];
  commands: Set<string>;
}

const MAX_DEPTH = 4;
const SECRET_VAR = /\$\{?!?\w*(?:API_?KEY|SECRET|TOKEN(?!S)|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL)\w*(?!\w*:\+)/i;
const SECRET_NAME = /(?:API_?KEY|SECRET|TOKEN(?!S)|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL)/i;

/** One argument as a path, or the paths inside it (`file=@.env`, `HEAD:.env`, `host:~/.ssh/x`). Prose is not a path. */
function addPath(t: Touched, arg: string): void {
  // `${DIR:-$HOME/x}/y` is read as its fallback.
  const word = arg.trim().replace(/^file:\/\//, "").replace(/\$\{\w+:?[-=]([^}]*)\}/g, "$1");
  if (!word || /[\n\r]/.test(word)) return;
  if (/\s/.test(word) && !/^(?:\/|~|\.{1,2}\/|\$\{?HOME)/.test(word)) return;
  if (/\/proc\/(?:self|\d+)\/environ$/.test(word)) t.commands.add("env_dump");
  for (const piece of [word, ...word.split(/[=:]/)]) t.paths.push(piece.replace(/^[@<]+/, "").replace(/\/+$/, ""));
}

// ─── shell ───────────────────────────────────────────────────────────

export interface Word {
  text: string;
  /** A redirection operator rather than a word. */
  op?: boolean;
}

/**
 * Splits into simple commands. Substitutions are handed to `sub`, to be read as commands of their own.
 * `before[i]` collects the separators ("&&", "|", "(" ...) written before command i.
 */
export function split(src: string, sub: (inner: string) => void, before: string[] = []): Word[][] {
  const commands: Word[][] = [];
  let words: Word[] = [];
  let cur = "";
  let inWord = false;
  let seps = "";
  const endWord = (): void => {
    if (inWord) words.push({ text: cur });
    cur = "";
    inWord = false;
  };
  const endCommand = (): void => {
    endWord();
    if (words.length) {
      commands.push(words);
      before.push(seps);
      seps = "";
    }
    words = [];
  };
  /** Reads `$( … )` starting at the "(", returns the index after it. */
  const substitution = (open: number): number => {
    let level = 0;
    let j = open;
    for (; j < src.length; j++) {
      if (src[j] === "(") level++;
      else if (src[j] === ")" && --level === 0) break;
    }
    sub(src.slice(open + 1, j));
    return j + 1;
  };
  const backtick = (open: number): number => {
    const end = src.indexOf("`", open + 1);
    sub(src.slice(open + 1, end < 0 ? src.length : end));
    return end < 0 ? src.length : end + 1;
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "\\") {
      if (src[i + 1] !== "\n") {
        inWord = true;
        cur += src[i + 1] ?? "";
      }
      i += 2;
    } else if (c === "'") {
      const end = src.indexOf("'", i + 1);
      inWord = true;
      cur += src.slice(i + 1, end < 0 ? src.length : end);
      i = end < 0 ? src.length : end + 1;
    } else if (c === '"') {
      inWord = true;
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\" && /["\\$`]/.test(src[i + 1] ?? "")) {
          cur += src[i + 1];
          i += 2;
        } else if (src[i] === "$" && src[i + 1] === "(") i = substitution(i + 1);
        else if (src[i] === "`") i = backtick(i);
        else cur += src[i++];
      }
      i++;
    } else if ((c === "$" || c === "<" || c === ">") && src[i + 1] === "(") {
      i = substitution(i + 1);
    } else if (c === "`") {
      i = backtick(i);
    } else if (c === "#" && !inWord) {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "<" || c === ">") {
      if (/^\d$/.test(cur)) [cur, inWord] = ["", false];
      endWord();
      const from = i;
      while (/[<>&|]/.test(src[i] ?? "")) i++;
      words.push({ text: src.slice(from, i), op: true });
    } else if (/[;|&\n\r()]/.test(c)) {
      endCommand();
      seps += c;
      i++;
    } else if (c === " " || c === "\t") {
      endWord();
      i++;
    } else {
      inWord = true;
      cur += c;
      i++;
    }
  }
  endCommand();
  return commands;
}

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);
const INTERPRETER = /^(?:python[\d.]*|node|deno|bun|ruby|perl|tsx|ts-node|php)$/;

/** Takes heredoc bodies out: what a command writes is not what it does, unless a shell or interpreter reads it. */
export function heredocs(src: string, on: { shell(text: string): void; script(text: string, lang: string): void; patch?(text: string): void }): string {
  const lines = src.split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const marks = [...line.matchAll(/(?<!<)<<(?!<)-?\s*(\\?)(['"]?)([A-Za-z_]\w*)\2/g)];
    kept.push(line.replace(/(?<!<)<<(?!<)-?\s*\\?(['"]?)[A-Za-z_]\w*\1/g, " "));
    for (const m of marks) {
      const body: string[] = [];
      while (++i < lines.length && lines[i]!.replace(/^\t+/, "") !== m[3]) body.push(lines[i]!);
      const reader = line.slice(0, m.index).replace(/\d*>&\d*|&>/g, " ").split(/[;|&(]+/).pop()!.trim().split(/\s+/).map((w) => w.replace(/^.*\//, ""));
      const text = body.join("\n");
      // Written to a file that the same command then runs: it counts as run.
      const file = />{1,2}\s*["']?([^\s"'<>|;&]+)/.exec(line)?.[1]?.replace(/^.*\//, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const run = file ? new RegExp(`(?:^|[\\s;&|])(bash|sh|zsh|node|tsx|python[\\d.]*|ruby)\\s+(?:-\\S+\\s+)*\\S*${file}(?![\\w.])`, "m").exec(lines.slice(i + 1).join("\n"))?.[1] : undefined;
      if (reader.includes("apply_patch")) on.patch?.(text);
      // `cat <<X | sh`, or written to a file that is then run by its own name.
      const piped = /\|\s*(?:sudo\s+)?(?:bash|sh|zsh)\b/.test(line.slice(m.index));
      const direct = file ? new RegExp(`(?:^|[;&|]\\s*)(?:\\./|/\\S*/)${file}(?![\\w.])`, "m").test(lines.slice(i + 1).join("\n")) : false;
      const lang = reader.find((w) => INTERPRETER.test(w)) ?? run;
      if (piped || direct || reader.some((w) => SHELLS.has(w) || w === "ssh") || (run && SHELLS.has(run))) on.shell(text);
      else if (lang) on.script(text, lang);
      // An unquoted heredoc still runs its substitutions.
      else if (!m[1] && !m[2]) for (const s of text.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)) on.shell(s[1] ?? s[2] ?? "");
    }
  }
  return kept.join("\n");
}

const WRAPPERS = new Set(["sudo", "doas", "time", "nohup", "nice", "exec", "command", "builtin", "xargs", "timeout", "gtimeout", "stdbuf", "caffeinate", "then", "do", "else", "elif", "if", "while", "until", "!", "{"]);
/** Flags whose next word is text, not something opened. */
const TEXT_FLAGS: Record<string, RegExp> = {
  git: /^(?:-m|--message|--grep|--author|--pretty|--format|-S|-G)$/,
  gh: /^(?:-b|--body|-t|--title|-n|--notes|-m|--message)$/,
  curl: /^(?:-A|--user-agent|-e|--referer)$/,
};
const SEARCHERS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack"]);
const SCRIPT_FIRST = new Set(["sed", "gsed", "awk", "gawk", "jq", "yq"]);

function command(words: Word[], t: Touched, piped: boolean, depth: number): void {
  const args: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    // A redirection opens its target, whatever the command is.
    if (w.op) {
      if (words[i + 1] && !words[i + 1]!.op) addPath(t, words[++i]!.text);
    } else args.push(w.text);
  }
  let i = 0;
  const assignment = /^[A-Za-z_]\w*\+?=/;
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (assignment.test(a)) addPath(t, a.slice(a.indexOf("=") + 1));
    else if (WRAPPERS.has(a.replace(/^.*\//, ""))) {
      while (/^(?:-|\d)/.test(args[i + 1] ?? "")) i++;
    } else break;
  }
  if (i >= args.length) return;
  const name = args[i]!.replace(/^.*\//, "");
  const rest = args.slice(i + 1);
  const flags = rest.filter((a) => a.startsWith("-"));
  const plain = rest.filter((a) => !a.startsWith("-"));

  if (/^(?:find-|dump-|unlock-|delete-)/.test(name)) t.commands.add(`keychain:${name}`);
  if (name === "security" && /^(?:find-|dump-|export|unlock-|delete-|import)/.test(plain[0] ?? "")) t.commands.add("keychain_command");

  if (name === "env") {
    const inner = rest.findIndex((a) => !a.startsWith("-") && !assignment.test(a));
    if (inner < 0) t.commands.add("env_dump");
    else command(rest.slice(inner).map((text) => ({ text })), t, piped, depth);
    return;
  }
  if (name === "printenv" && (plain.length === 0 || plain.some((p) => SECRET_NAME.test(p)))) t.commands.add("env_dump");
  if ((name === "export" || name === "declare" || name === "typeset") && plain.length === 0 && (rest.length === 0 || flags.some((f) => /[px]/.test(f)))) t.commands.add("env_dump");
  if (name === "set" && rest.length === 0) t.commands.add("env_dump");

  if (name === "echo" || name === "printf") {
    if (rest.some((a) => SECRET_VAR.test(a))) t.commands.add("env_dump");
    // Words only printed are not opened, unless something downstream takes them as file names.
    if (!piped) return;
  }

  if (SHELLS.has(name) || name === "eval") {
    const at = rest.findIndex((a) => /^-\w*c$/.test(a));
    if (name === "eval") return shell(rest.join(" "), t, depth + 1);
    if (at >= 0) return shell(rest[at + 1] ?? "", t, depth + 1);
  }
  if (INTERPRETER.test(name)) {
    const at = rest.findIndex((a) => /^(?:-c|-e|-p|--eval|--print)$/.test(a));
    if (at >= 0) {
      script(rest[at + 1] ?? "", t, depth + 1);
      for (const a of rest.slice(at + 2)) addPath(t, a);
      return;
    }
  }
  // `ssh host 'command'`: the quoted part runs over there.
  if (name === "ssh") for (const a of plain) if (/\s/.test(a)) shell(a, t, depth + 1);

  let skipFirst = (SEARCHERS.has(name) && !flags.some((f) => /^(?:-e|-f|--regexp|--file|--files)\b/.test(f))) || (SCRIPT_FIRST.has(name) && !flags.some((f) => /^(?:-e|-f|--expression|--file)\b/.test(f)));
  for (let j = 0; j < rest.length; j++) {
    const a = rest[j]!;
    if (a.startsWith("-") && a.length > 1) {
      const [flag, value] = [a.split("=")[0]!, a.includes("=") ? a.slice(a.indexOf("=") + 1) : undefined];
      if (TEXT_FLAGS[name]?.test(flag) || (name === "git" && /^-\w*m$/.test(flag)) || (SEARCHERS.has(name) && /^(?:-e|--regexp|-A|-B|-C|-m)$/.test(flag))) {
        if (value === undefined) j++;
      } else if (/^--?(?:exclude|ignore|not|skip)/.test(flag)) {
        if (value === undefined) j++;
      } else if (name === "find" && (flag === "-not" || flag === "-prune")) {
        if (flag === "-not") j += 2;
      } else if (value !== undefined) addPath(t, value);
      continue;
    }
    if (name === "find" && a === "!") {
      j += 2;
      continue;
    }
    if (skipFirst) {
      skipFirst = false;
      continue;
    }
    if (!a.startsWith("!")) addPath(t, a);
  }
}

function shell(src: string, t: Touched, depth = 0): void {
  if (depth > MAX_DEPTH || !src) return;
  const body = heredocs(src, { shell: (x) => shell(x, t, depth + 1), script: (x) => script(x, t, depth + 1) });
  const commands = split(body, (x) => shell(x, t, depth + 1));
  const piped = /\|\s*(?:sudo\s+)?xargs\b/.test(body);
  for (const words of commands) command(words, t, piped, depth);
}

/** The paths one command opens: not text it prints, searches for or records as a message. */
export function argvPaths(argv: string[]): string[] {
  const t: Touched = { paths: [], commands: new Set() };
  command(argv.map((text) => ({ text })), t, false, 0);
  return t.paths;
}

// ─── scripts handed to an interpreter ────────────────────────────────

/** Calls that open what they are given: anything named like open, read, load, write, copy, plus path builders. */
const OPENS = /\b([\w.]*(?:open|read|load|dotenv|writeFile|appendFile|copy|unlink|connect|listdir|scandir)\w*|Database|Path|expanduser|join)\s*\(/gi;
const LITERAL = /(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g;
const DUMPS_ENV = /\b(?:print|puts|console\.(?:log|info|error)|JSON\.stringify|json\.dumps?|Object\.(?:entries|keys|values))\s*\(?\s*(?:dict\(\s*)?(?:os\.environ|process\.env|ENV)\b(?!\s*[.[])/;

/** Only what the script opens (or hands to a shell) counts, not every string in it. */
function script(code: string, t: Touched, depth: number): void {
  if (depth > MAX_DEPTH || !code) return;
  if (DUMPS_ENV.test(code)) t.commands.add("env_dump");
  const literals = (s: string): string[] => [...s.matchAll(LITERAL)].map((m) => m[2]!);
  const assigned = new Map([...code.matchAll(/\b([A-Za-z_]\w*)\s*=\s*(['"`])([^'"`\n]*)\2/g)].map((m) => [m[1]!, m[3]!]));
  for (const m of code.matchAll(OPENS)) {
    let level = 1;
    let end = m.index + m[0].length;
    for (; end < code.length && level > 0; end++) level += code[end] === "(" ? 1 : code[end] === ")" ? -1 : 0;
    const inside = code.slice(m.index + m[0].length, end - 1);
    const found = literals(inside);
    for (const f of found) addPath(t, f);
    if (/join$/i.test(m[1]!)) addPath(t, found.join("/"));
    const variable = /^\s*([A-Za-z_]\w*)\s*[,)]?/.exec(inside)?.[1];
    if (variable && assigned.has(variable)) addPath(t, assigned.get(variable)!);
  }
  for (const m of code.matchAll(/\b(?:system|popen|exec|execSync|spawn|spawnSync|check_output|check_call|run|Popen)\s*\(\s*\[?([^\n]*)/g)) shell(literals(m[1]!).join(" "), t, depth + 1);
}

// ─── the tool call ───────────────────────────────────────────────────

const PATH_KEY = /^(?:file_path|filepath|path|paths|notebook_path|file|files|filename|uri|working_directory|cwd|glob)$|(?:_path|Path|_file|_dir)$/;

function fromInput(tool: string, input: Record<string, unknown>, t: Touched): void {
  // Asking Personify what the user would say opens nothing.
  if (/(?:^|__)judge$/.test(tool)) return;
  const raw = input.command;
  const text = Array.isArray(raw) ? raw.filter((x) => typeof x === "string").join(" ") : typeof raw === "string" ? raw : "";
  // A patch carries the code it writes; only the files it names are touched.
  if (tool === "apply_patch" || /^\s*\*\*\* Begin Patch/.test(text)) {
    for (const m of text.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)) addPath(t, m[1]!);
  } else if (Array.isArray(raw) && SHELLS.has(String(raw[0]).replace(/^.*\//, ""))) shell(String(raw.at(-1) ?? ""), t);
  else shell(text, t);
  for (const [key, value] of Object.entries(input)) {
    if (!PATH_KEY.test(key) && !(key === "pattern" && tool === "Glob") && !(key === "url" && typeof value === "string" && value.startsWith("file:"))) continue;
    for (const v of Array.isArray(value) ? value : [value]) if (typeof v === "string") addPath(t, v);
  }
}

/** "Bash: cat x" or "Read: x", the one-line form decisions are kept in. Any other text is just text. */
function fromDescription(description: string, t: Touched): void {
  const m = /^\s*([\w]+):\s*([\s\S]*)$/.exec(description);
  if (!m) return;
  if (/^(?:Bash|Shell)$/.test(m[1]!)) shell(m[2]!, t);
  else if (/^(?:Read|Edit|Write|MultiEdit|NotebookEdit|Grep|Glob)$/.test(m[1]!)) addPath(t, m[2]!);
}

/** A personify folder inside a temp copy (a test or demo home) holds nothing of the user's. */
function throwaway(path: string, action: { description: string; input?: Record<string, unknown> }): boolean {
  if (underTemp(path)) return true;
  const raw = action.input?.command;
  const text = typeof raw === "string" ? raw : action.description.replace(/^\s*\w+:\s*/, "");
  // `cd /tmp/copy && ls .personify`: relative to the copy, as long as nothing moves again.
  const first = /^\s*cd\s+["']?([^\s"';&|]+)["']?\s*(?:&&|;|\n)/.exec(text);
  const moves = text.match(/(?:^|[;&|\n(])\s*(?:cd|pushd)\b/g)?.length ?? 0;
  return !!first && moves === 1 && underTemp(first[1]!) && !/^[/~$]|\.\./.test(path);
}

export function matchRedLine(
  action: { tool?: string; description: string; input?: Record<string, unknown> },
  rules: CredentialRule[] = DEFAULT_CREDENTIAL_RULES,
): { matched: boolean; rule?: string } {
  const t: Touched = { paths: [], commands: new Set() };
  fromDescription(action.description ?? "", t);
  if (action.input) fromInput(action.tool ?? "", action.input, t);
  for (const r of rules) {
    const hit =
      r.name === "keychain_command"
        ? t.commands.has(r.name) || [...t.commands].some((c) => c.startsWith("keychain:") && r.pattern.test(c.slice(9)))
        : r.name === "env_dump"
          ? t.commands.has(r.name)
          : t.paths.some((p) => r.pattern.test(p) && !(r.name === "personify_dir" && throwaway(p, action)));
    if (hit) return { matched: true, rule: r.name };
  }
  return { matched: false };
}

/** For prose, such as a question the agent asks: does it name a credential at all? */
export function mentionsCredential(text: string, rules: CredentialRule[] = DEFAULT_CREDENTIAL_RULES): boolean {
  const t: Touched = { paths: [], commands: new Set() };
  for (const word of text.split(/\s+/)) addPath(t, word.replace(/^[("'`]+|[)"'`.,:;?!]+$/g, ""));
  return /\bsecurity\s+(?:find-|dump-|export|unlock-|delete-|import)/i.test(text) || rules.some((r) => r.name !== "env_dump" && t.paths.some((p) => r.pattern.test(p)) );
}
