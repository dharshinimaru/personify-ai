/**
 * What an action does, for the red lines. Pure.
 *
 * A shell command is read as the commands it actually runs (through `&&`, `;`, `|`, subshells,
 * `bash -c`, `xargs`, `sudo`, `npx` and the like). Text that is only printed, searched for, committed
 * as a message or written into a file is not something the command does. A script handed to an
 * interpreter counts for the calls it makes, not for the words in its strings.
 */
import { posix } from "node:path";
import { argvPaths, heredocs, split, type Word } from "./redLines.js";
import { underTemp } from "./tempPaths.js";

export type RedAction = "delete_files" | "force_push" | "rewrite_history" | "db_migration" | "add_dependency";

export interface Effects {
  actions: Set<RedAction>;
  /** Paths it opens, writes or removes, as written (and joined to a `cd` inside the command). */
  paths: string[];
  /** It couldn't be read to the end: the caller should fall back to matching the text. */
  unread: boolean;
}

interface Ctx {
  out: Effects;
  /** Where relative paths are, when known. */
  cwd: string | undefined;
  /** The session's folder: nothing inside it is throwaway, wherever it lives. */
  home: string | undefined;
  vars: Map<string, string>;
  depth: number;
}

const MAX_DEPTH = 8;
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);
const INTERPRETER = /^(?:python[\d.]*|node|deno|bun|ruby|perl|tsx|ts-node|php)$/;
const UNKNOWN = "$unknown";

const base = (s: string): string => s.replace(/^.*\//, "");
const MIGRATION_DIR = /(?:^|\/)(?:migrations|db\/migrate)\//i;

/** A copy of the context for a child shell: its `cd` and variables stay inside it. */
const child = (c: Ctx): Ctx => ({ ...c, vars: new Map(c.vars), depth: c.depth + 1 });

function expand(word: string, c: Ctx): string {
  return word.replace(/\$\{(\w+)(?::?[-=]([^}]*))?\}|\$(\w+)/g, (all, a: string | undefined, fallback: string | undefined, b: string | undefined) => {
    const name = a ?? b!;
    const v = c.vars.get(name);
    if (v !== undefined) return v;
    if (name === "TMPDIR") return "/tmp";
    if (name === "PWD" && c.cwd) return c.cwd;
    return fallback !== undefined ? expand(fallback, c) : all;
  });
}

/** Absolute where it can be; `undefined` when it can't be known. */
function resolve(path: string, c: Ctx): string | undefined {
  const p = expand(path, c);
  if (p.startsWith("$") || p.startsWith("~") || p === "") return undefined;
  if (p.startsWith("/")) return posix.normalize(p);
  return c.cwd ? posix.join(c.cwd, p) : undefined;
}

/** Throwaway: under a temp folder, and not part of the session's own project. */
function disposable(path: string, c: Ctx): boolean {
  const p = resolve(path, c);
  if (p === undefined || !underTemp(p)) return false;
  return !c.home || (p !== c.home && !p.startsWith(`${c.home.replace(/\/$/, "")}/`));
}

function touch(path: string, c: Ctx): void {
  if (!path || /^\d+$/.test(path) || path === "/dev/null") return;
  const p = expand(path, c);
  c.out.paths.push(p);
  // `cd db && cat schema.sql` opens db/schema.sql.
  if (c.cwd && c.cwd !== c.home && !/^[/~$]/.test(p)) {
    const full = posix.join(c.cwd, p);
    c.out.paths.push(c.home && full.startsWith(`${c.home}/`) ? full.slice(c.home.length + 1) : full);
  }
}

function wrote(path: string, c: Ctx): void {
  touch(path, c);
  const p = expand(path, c);
  if (MIGRATION_DIR.test(resolve(p, c) ?? p) && !disposable(p, c)) c.out.actions.add("db_migration");
}

function remove(targets: string[], c: Ctx): void {
  for (const t of targets) wrote(t, c);
  if (!targets.length || targets.some((t) => !disposable(t, c))) c.out.actions.add("delete_files");
}

// ─── wrappers ─────────────────────────────────────────────────────────

const PLAIN_WRAPPERS = new Set(["sudo", "doas", "time", "nohup", "nice", "exec", "command", "builtin", "stdbuf", "caffeinate", "then", "do", "else", "elif", "if", "while", "until", "!", "{", "setsid", "ionice"]);
/** Wrapper flags that take the next word. */
const WRAPPER_VALUE = /^(?:-u|--user|-g|--group|-n|-k|--kill-after|-s|--signal|-I|-L|-P|-E|-d|--delimiter)$/;
const RUNNERS = /^(?:npx|bunx|uvx|pipx)$/;
const NODE_TOOLS = /^(?:prisma|knex|sequelize|sequelize-cli|drizzle-kit|typeorm|tsx|ts-node|node)$/;

function skipFlags(argv: string[], from: number, takesValue: RegExp): number {
  let i = from;
  while (i < argv.length && argv[i]!.startsWith("-") && argv[i] !== "--") i += takesValue.test(argv[i]!) ? 2 : 1;
  return argv[i] === "--" ? i + 1 : i;
}

/** Strips `sudo`, `env X=1`, `npx`, `xargs`, `poetry run` ... down to the command that does something. */
function unwrap(argv: string[]): string[] {
  let a = argv;
  for (let guard = 0; guard < 12 && a.length; guard++) {
    const name = base(a[0]!);
    const next = a[1] ?? "";
    if (PLAIN_WRAPPERS.has(name)) a = a.slice(skipFlags(a, 1, WRAPPER_VALUE));
    else if (name === "timeout" || name === "gtimeout") a = a.slice(skipFlags(a, 1, WRAPPER_VALUE) + 1);
    else if (name === "env") {
      let i = skipFlags(a, 1, /^(?:-u|--unset|-C|--chdir)$/);
      while (/^\w+=/.test(a[i] ?? "")) i++;
      a = a.slice(i);
    } else if (name === "xargs") {
      const rest = a.slice(skipFlags(a, 1, WRAPPER_VALUE));
      return rest.length ? [...unwrap(rest), UNKNOWN] : [];
    } else if (RUNNERS.test(name)) a = a.slice(skipFlags(a, 1, /^(?:-p|--package)$/));
    else if ((name === "npm" || name === "pnpm" || name === "yarn") && (next === "exec" || next === "dlx")) a = a.slice(skipFlags(a, 2, /^(?:-p|--package)$/));
    else if ((name === "pnpm" || name === "yarn") && NODE_TOOLS.test(next)) a = a.slice(1);
    else if (/^(?:poetry|uv|pipenv|pdm|rye)$/.test(name) && next === "run") a = a.slice(skipFlags(a, 2, /^(?:--with|--python|-p)$/));
    else if (name === "bundle" && next === "exec") a = a.slice(2);
    else if (/^python[\d.]*$/.test(name) && a.includes("-m")) a = a.slice(a.indexOf("-m") + 1);
    else if (name === "docker" || name === "docker-compose" || name === "podman") {
      const at = a.findIndex((x) => x === "exec" || x === "run");
      if (at < 0) return a;
      // The word after the flags is the container or service; what follows runs in it.
      a = a.slice(skipFlags(a, at + 1, /^(?:-e|--env|-u|--user|-w|--workdir|-v|--volume|-p|--publish|--name|--network|--entrypoint)$/) + 1);
    } else break;
  }
  return a;
}

// ─── one command ──────────────────────────────────────────────────────

function git(args: string[], c: Ctx): void {
  let i = 0;
  let here = c;
  while (i < args.length && args[i]!.startsWith("-")) {
    if (args[i] === "-C" && args[i + 1]) here = { ...c, cwd: resolve(args[i + 1]!, c) };
    i += /^(?:-C|-c|--git-dir|--work-tree|--namespace)$/.test(args[i]!) ? 2 : 1;
  }
  const verb = args[i];
  const rest = args.slice(i + 1);
  const flags = rest.filter((a) => a.startsWith("-"));
  if (verb === "push") {
    if (flags.some((f) => /^--force(?:-with-lease)?(?:=|$)/.test(f) || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(f)) || rest.some((a) => /^\+\S/.test(a))) c.out.actions.add("force_push");
  } else if (verb === "rebase" || verb === "filter-branch" || verb === "filter-repo") {
    if (!flags.some((f) => /^--(?:abort|help)$/.test(f))) c.out.actions.add("rewrite_history");
  } else if ((verb === "commit" && flags.includes("--amend")) || (verb === "reset" && flags.includes("--hard"))) c.out.actions.add("rewrite_history");
  else if (verb === "rm") remove(rest.filter((a) => !a.startsWith("-")), here);
  else if (verb === "clean" && !flags.some((f) => /^(?:--dry-run|-[a-zA-Z]*n[a-zA-Z]*)$/.test(f))) {
    const named = rest.filter((a) => !a.startsWith("-"));
    remove(named.length ? named : ["."], here);
  } else if (verb === "mv") for (const a of rest.filter((x) => !x.startsWith("-"))) wrote(a, here);
}

function packages(name: string, args: string[], c: Ctx): void {
  const plain = args.slice(skipFlags(args, 0, /^(?:--prefix|-C|--dir|--filter|-F|-w|--workspace|--cwd)$/)).filter((a) => !a.startsWith("-"));
  const [verb = "", next = ""] = plain;
  const adds =
    (/^(?:npm|pnpm|yarn|bun)$/.test(name) && /^(?:i|install|add)$/.test(verb)) ||
    (/^pip[\d.]*$/.test(name) && verb === "install") ||
    (name === "uv" && (verb === "add" || (verb === "pip" && next === "install"))) ||
    ((name === "poetry" || name === "cargo") && verb === "add") ||
    (name === "go" && verb === "get") ||
    ((name === "gem" || name === "brew") && verb === "install") ||
    (name === "yarn" && verb === "workspace" && plain[2] === "add");
  if (adds) c.out.actions.add("add_dependency");
}

/** Does this run a database migration? */
function migrates(name: string, args: string[]): boolean {
  if (args.some((a) => a === "--help" || a === "-h" || a === "--dry-run")) return false;
  const plain = args.filter((a) => !a.startsWith("-"));
  const [a = "", b = ""] = plain;
  const any = (re: RegExp): boolean => plain.some((x) => re.test(x));
  switch (name) {
    case "prisma":
      return (a === "migrate" && !/^(?:status|diff)$/.test(b)) || (a === "db" && /^(?:push|execute)$/.test(b));
    case "alembic":
      return any(/^(?:upgrade|downgrade|stamp)$/);
    case "knex":
      return /^migrate(?::|$)/.test(a) && !/^migrate:(?:status|list|currentVersion|make)$/.test(a) && !/^(?:status|list|make)$/.test(b);
    case "rails":
    case "rake":
      return any(/^db:(?:migrate(?!:status)|rollback|schema:load|reset|drop|setup|prepare)/);
    case "manage.py":
    case "django-admin":
      return a === "migrate" || a === "flush";
    case "flask":
      return a === "db" && /^(?:upgrade|downgrade|stamp)$/.test(b);
    case "supabase":
      return (a === "db" && /^(?:push|reset)$/.test(b)) || (a === "migration" && /^(?:up|repair)$/.test(b));
    case "flyway":
      return any(/^(?:migrate|undo|clean|baseline|repair)$/);
    case "liquibase":
      return any(/^(?:update|rollback|dropAll)/i);
    case "sequelize":
    case "sequelize-cli":
      return any(/^db:(?:migrate(?!:status)|rollback|drop|seed)/);
    case "drizzle-kit":
      return /^(?:push|migrate|drop)(?::|$)/.test(a);
    case "typeorm":
    case "typeorm-ts-node-commonjs":
      return any(/^(?:migration:(?:run|revert)|schema:(?:sync|drop))$/);
    case "goose":
    case "dbmate":
    case "migrate":
      return any(/^(?:up|up-to|down|down-to|redo|reset|rollback|migrate|force|goto|drop)$/);
    case "sqlx":
      return a === "migrate" && /^(?:run|revert)$/.test(b);
    case "diesel":
      return a === "migration" && /^(?:run|revert|redo)$/.test(b);
    case "atlas":
      return (a === "migrate" || a === "schema") && b === "apply";
    case "mix":
      return any(/^ecto\.(?:migrate|rollback|reset|drop)$/);
    case "dotnet":
      return a === "ef" && b === "database";
    case "npm":
    case "pnpm":
    case "yarn":
    case "bun": {
      const script = a === "run" || a === "run-script" ? b : name === "npm" ? "" : a;
      return /migrat/i.test(script) && !/status|make|create|generate|test/i.test(script);
    }
    case "make":
    case "just":
    case "task":
      return any(/migrat/i) && !any(/status|test/i);
    default:
      return false;
  }
}

/** A script file that says it migrates, being run: `./migrate.sh`, `node scripts/migrate.js`. */
const migrationScript = (path: string): boolean => /migrat/i.test(base(path)) && /\.(?:sh|js|mjs|cjs|ts|py|rb|php|pl)$/.test(path) && !/test|spec/i.test(path);

function one(argv: string[], c: Ctx, feed: string[]): void {
  const full = argv.map((a) => expand(a, c));
  const name = base(full[0] ?? "");
  const rest = full.slice(1);
  if (!name) return;
  const plain = rest.filter((a) => !a.startsWith("-"));

  if (name === "cd" || name === "pushd") {
    c.cwd = resolve(plain[0] ?? "~", c);
    return;
  }
  if (SHELLS.has(name) || name === "eval") {
    const at = rest.findIndex((a) => /^-\w*c$/.test(a));
    if (name === "eval") return shell(rest.join(" "), child(c));
    if (at >= 0) return shell(rest[at + 1] ?? "", child(c));
    if (plain[0] && migrationScript(plain[0])) c.out.actions.add("db_migration");
    for (const f of feed) shell(f, child(c));
    for (const p of argvPaths(full)) touch(p, c);
    return;
  }
  if (name === "trap") return shell(plain[0] ?? "", child(c));
  if (name === "ssh") {
    const remote = plain.slice(1).join(" ");
    if (remote) shell(remote, { ...child(c), cwd: undefined, home: undefined });
    for (const p of argvPaths(full.filter((a) => !/\s/.test(a)))) touch(p, c);
    return;
  }
  if (INTERPRETER.test(name)) {
    const at = rest.findIndex((a) => /^(?:-c|-e|-p|--eval|--print)$/.test(a));
    if (at >= 0) {
      script(rest[at + 1] ?? "", name, child(c));
      for (const a of rest.slice(at + 2)) touch(a, c);
      return;
    }
    const file = plain[0] ?? "";
    if (file && migrationScript(file)) c.out.actions.add("db_migration");
    if (base(file) === "manage.py" && migrates("manage.py", rest.slice(rest.indexOf(file) + 1))) c.out.actions.add("db_migration");
    for (const f of feed) script(f, name, child(c));
    for (const p of argvPaths(full)) touch(p, c);
    return;
  }

  if (name === "git") git(rest, c);
  else if (/^(?:rm|rmdir|unlink|shred|trash|trash-put|del|srm)$/.test(name)) {
    const end = rest.indexOf("--");
    remove([...rest.slice(0, end < 0 ? rest.length : end).filter((a) => !a.startsWith("-")), ...(end < 0 ? [] : rest.slice(end + 1))], c);
    return;
  } else if (name === "find") {
    const first = rest.findIndex((a) => /^[-!(]/.test(a));
    const roots = rest.slice(0, first < 0 ? rest.length : first);
    const where = roots.length ? roots : ["."];
    if (rest.includes("-delete")) remove(where, c);
    for (let i = 0; i < rest.length; i++) {
      if (!/^-(?:exec|execdir|ok|okdir)$/.test(rest[i]!)) continue;
      const end = rest.findIndex((a, j) => j > i && (a === ";" || a === "+"));
      const inner = unwrap(rest.slice(i + 1, end < 0 ? rest.length : end));
      if (/^(?:rm|rmdir|unlink|shred|trash)$/.test(base(inner[0] ?? ""))) remove(where, c);
      else if (inner.length) one(inner.filter((a) => a !== "{}"), child(c), []);
    }
  } else if (name === "tee" || name === "touch" || name === "truncate") for (const a of plain) wrote(a, c);
  else if (name === "mv" || name === "cp" || name === "install" || name === "ln" || name === "rsync") {
    const dest = plain.at(-1);
    if (name === "mv") for (const a of plain.slice(0, -1)) wrote(a, c);
    if (dest && plain.length > 1) wrote(dest, c);
    if (name === "rsync" && rest.some((a) => /^--(?:delete|remove-source-files)/.test(a)) && dest) remove([dest], c);
  } else if ((name === "sed" || name === "gsed" || name === "perl") && rest.some((a) => /^-[a-zA-Z]*i|^--in-place/.test(a))) for (const a of argvPaths(full)) wrote(a, c);
  else if ((name === "aws" && plain[0] === "s3" && plain[1] === "rm") || (name === "gsutil" && plain[0] === "rm")) c.out.actions.add("delete_files");
  else if (name === "psql" || name === "mysql" || name === "sqlite3") {
    const at = rest.findIndex((a) => a === "-f" || a === "--file");
    const file = at >= 0 ? rest[at + 1] : undefined;
    if (file && MIGRATION_DIR.test(resolve(file, c) ?? file)) c.out.actions.add("db_migration");
  }
  packages(name, rest, c);
  if (migrates(name, rest) || (argv[0]!.includes("/") && migrationScript(argv[0]!))) c.out.actions.add("db_migration");
  for (const p of argvPaths(full)) touch(p, c);
}

// ─── the whole command line ───────────────────────────────────────────

/** A command whose name can't be known (`$(which x) -rf`): the text has to speak for itself. */
const dynamic = (name: string): boolean => name.startsWith("$") || name.startsWith("-");

function shell(src: string, c: Ctx): void {
  if (!src) return;
  if (c.depth > MAX_DEPTH) {
    c.out.unread = true;
    return;
  }
  const text = src.replace(/\$\(\s*mktemp\b[^()]*\)|`\s*mktemp\b[^`]*`/g, "/tmp/mktemp.XXXX");
  const patched = (patch: string): void => {
    for (const m of patch.matchAll(/^\*\*\* (?:(Add|Update|Delete) File|Move to): (.+)$/gm)) {
      if (m[1] === "Delete") remove([m[2]!], c);
      else wrote(m[2]!, c);
    }
  };
  const body = heredocs(text, { shell: (x) => shell(x, child(c)), script: (x, lang) => script(x, lang, child(c)), patch: patched });
  const before: string[] = [];
  const commands = split(body, (x) => shell(x, child(c)), before);
  const outer: (string | undefined)[] = [];
  commands.forEach((words: Word[], i) => {
    for (const ch of before[i] ?? "") {
      if (ch === "(") outer.push(c.cwd);
      else if (ch === ")" && outer.length) c.cwd = outer.pop();
    }
    const args: string[] = [];
    const feed: string[] = [];
    for (let j = 0; j < words.length; j++) {
      const w = words[j]!;
      if (!w.op) {
        args.push(w.text);
        continue;
      }
      const target = words[j + 1];
      if (!target || target.op) continue;
      j++;
      if (w.text.startsWith("<<<")) feed.push(target.text);
      else if (w.text.includes(">")) wrote(target.text, c);
      else touch(target.text, c);
    }
    // Printed into a shell or interpreter: that text is run.
    const prior = commands[i - 1];
    if (prior && /^\|[^|]?$|^\|&$/.test(before[i] ?? "")) {
      const from = prior.filter((w) => !w.op).map((w) => w.text);
      if (/^(?:echo|printf)$/.test(base(from[0] ?? ""))) feed.push(from.slice(1).filter((a) => !/^-[neE]+$/.test(a)).join(" ").replace(/\\n/g, "\n"));
    }

    let k = 0;
    for (; k < args.length; k++) {
      const m = /^([A-Za-z_]\w*)\+?=([\s\S]*)$/.exec(args[k]!);
      if (!m) break;
      c.vars.set(m[1]!, expand(m[2]!, c) || UNKNOWN);
      touch(m[2]!, c);
    }
    const argv = args.slice(k);
    if (!argv.length) return;
    if (/^(?:export|local|declare|readonly|typeset)$/.test(argv[0]!)) {
      for (const a of argv.slice(1)) {
        const m = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(a);
        if (m) c.vars.set(m[1]!, expand(m[2]!, c) || UNKNOWN);
      }
      return;
    }
    if (argv[0] === "for" && argv[2] === "in") {
      // The loop variable is throwaway only if everything it walks over is.
      const over = argv.slice(3);
      c.vars.set(argv[1]!, over.length && over.every((a) => disposable(a, c)) ? expand(over[0]!, c) : UNKNOWN);
      return;
    }
    const run = unwrap(argv);
    if (!run.length) return;
    if (dynamic(expand(run[0]!, c))) c.out.unread = true;
    one(run, c, feed);
  });
}

// ─── a script handed to an interpreter ────────────────────────────────

interface Literal {
  at: number;
  value: string;
}

/** The code with string contents and comments blanked, and the strings that were there. */
function mask(code: string, lang: string): { masked: string; literals: Literal[] } {
  const hashes = /^(?:python|ruby|perl|php)/.test(lang);
  const slashes = !/^(?:python|ruby|perl)/.test(lang);
  const literals: Literal[] = [];
  let masked = "";
  let i = 0;
  const blank = (to: number): void => {
    masked += code.slice(i, to).replace(/[^\n]/g, " ");
    i = to;
  };
  while (i < code.length) {
    const c = code[i]!;
    const triple = code.startsWith('"""', i) ? '"""' : code.startsWith("'''", i) ? "'''" : undefined;
    if (triple) {
      const end = code.indexOf(triple, i + 3);
      literals.push({ at: i, value: code.slice(i + 3, end < 0 ? code.length : end) });
      blank(end < 0 ? code.length : end + 3);
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < code.length && code[j] !== c && (c === "`" || code[j] !== "\n")) j += code[j] === "\\" ? 2 : 1;
      literals.push({ at: i, value: code.slice(i + 1, j).replace(/\\(["'`\\])/g, "$1") });
      masked += c;
      i++;
      blank(Math.min(j, code.length));
      if (code[i] === c) {
        masked += c;
        i++;
      }
    } else if (hashes && c === "#") {
      const end = code.indexOf("\n", i);
      blank(end < 0 ? code.length : end);
    } else if (slashes && code.startsWith("//", i)) {
      const end = code.indexOf("\n", i);
      blank(end < 0 ? code.length : end);
    } else if (slashes && code.startsWith("/*", i)) {
      const end = code.indexOf("*/", i + 2);
      blank(end < 0 ? code.length : end + 2);
    } else {
      masked += c;
      i++;
    }
  }
  return { masked, literals };
}

const TEMP_CALL = /\b(?:mkdtemp\w*|tmpdir|gettempdir|tempfile|TemporaryDirectory|NamedTemporaryFile|mktemp\w*)\b/;

function script(code: string, lang: string, c: Ctx): void {
  if (!code) return;
  if (c.depth > MAX_DEPTH) {
    c.out.unread = true;
    return;
  }
  const { masked, literals } = mask(code, lang);
  const within = (from: number, to: number): string[] => literals.filter((l) => l.at >= from && l.at < to).map((l) => l.value);
  /** `name = <expression>`: the one string in it, or "temp". */
  const assigned = new Map<string, string | { temp: true }>();
  for (const m of masked.matchAll(/\b([A-Za-z_]\w*)\s*=(?!=)\s*([^\n;]*)/g)) {
    const from = m.index + m[0].length - m[2]!.length;
    const found = within(from, from + m[2]!.length);
    if (TEMP_CALL.test(m[2]!)) assigned.set(m[1]!, { temp: true });
    else if (found.length === 1 && /^\s*["'`]/.test(m[2]!)) assigned.set(m[1]!, found[0]!);
  }
  const calls = [...masked.matchAll(/((?:[A-Za-z_$][\w$]*\s*\.\s*)*)([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => {
    const open = m.index + m[0].length;
    let level = 1;
    let end = open;
    for (; end < masked.length && level > 0; end++) level += masked[end] === "(" ? 1 : masked[end] === ")" ? -1 : 0;
    // `/re/.exec(x)`: called on a value, so not the bare function of that name.
    const method = !m[1] && masked[m.index - 1] === ".";
    return { on: method ? "?" : m[1]!.replace(/[\s.]+$/, ""), name: m[2]!, from: open, to: end - 1 };
  });
  // Ruby and Perl: `system "..."` without parentheses.
  for (const m of masked.matchAll(/\bsystem\s+(?=["'`])/g)) {
    const eol = masked.indexOf("\n", m.index);
    calls.push({ on: "", name: "system", from: m.index + m[0].length, to: eol < 0 ? masked.length : eol });
  }

  for (const { on, name, from, to } of calls) {
    const strings = within(from, to);
    const args = masked.slice(from, to);
    const processy = on === "" || /^(?:child_process|childProcess|cp|os|subprocess|sp|Kernel|shell)$/.test(on);
    // `require("child_process").execSync(...)`: those two names mean nothing else.
    const shells = /^(?:execSync|execFileSync|spawnSync)$/.test(name) || (/^(?:system|popen|exec|execSync|execFile|execFileSync|spawn|spawnSync|check_output|check_call|Popen)$/.test(name) && processy) || (/^(?:run|call)$/.test(name) && /^(?:subprocess|sp)$/.test(on));
    if (shells) {
      const quote = (s: string): string => (/[\s;&|'"<>()]/.test(s) ? `'${s.replace(/'/g, "'\\''")}'` : s);
      if (strings.length) shell(strings.length === 1 ? strings[0]! : strings.map(quote).join(" "), child(c));
      continue;
    }
    const removes =
      /^(?:unlink|unlinkSync|rmSync|rmdirSync|rmtree|rm_rf|rm_r|removeSync)$/.test(name) ||
      (/^(?:rm|rmdir|remove|removedirs|delete)$/.test(name) && /^(?:os|fs|fsp|fs\.promises|File|FileUtils|Dir|shutil|Deno)$/.test(on)) ||
      (/^(?:rm|rmdir)$/.test(name) && on === "");
    const opens = /open|read|write|append|copy|rename|replace|listdir|scandir|Database|^Path$|join$/i.test(name) && !/^(?:console|process|JSON|str|re)\b/.test(on);
    if (!removes && !opens) continue;
    const variable = /^\s*([A-Za-z_]\w*)\s*(?:[,)]|$)/.exec(args)?.[1] ?? (removes && !strings.length ? /(?:^|\.)([A-Za-z_]\w*)$/.exec(on)?.[1] : undefined);
    const known = variable ? assigned.get(variable) : undefined;
    const target = strings[0] ?? (typeof known === "string" ? known : undefined);
    if (removes) {
      if (TEMP_CALL.test(args) || (typeof known === "object" && known.temp)) continue;
      if (target !== undefined) remove([target], c);
      // A path built at run time, in a script that makes no temp files of its own.
      else if (!TEMP_CALL.test(masked)) c.out.actions.add("delete_files");
      continue;
    }
    const writes = /write|append|copy|rename|replace/i.test(name) || (/open$/i.test(name) && strings.slice(1).some((s) => /^[wax]/.test(s)));
    for (const s of name.endsWith("join") ? [strings.join("/")] : target !== undefined ? [target] : []) {
      if (writes) wrote(s, c);
      else touch(s, c);
    }
  }
  // Path("x").unlink(), Path("x").write_text(...)
  for (const m of masked.matchAll(/\bPath\s*\(\s*["']/g)) {
    const lit = literals.find((l) => l.at >= m.index);
    const after = /^[^()\n]*\(\s*["'][^"'\n]*["']\s*\)\s*\.\s*(unlink|rmdir|write_text|write_bytes)\s*\(/.exec(masked.slice(m.index));
    if (!lit || !after) continue;
    if (after[1]!.startsWith("write")) wrote(lit.value, c);
    else remove([lit.value], c);
  }
}

// ─── the tool call ────────────────────────────────────────────────────

/** What a shell command (a string, or an argv array) would do. `cwd` is the session's folder. */
export function effectsOf(command: string | string[], cwd?: string): Effects {
  const out: Effects = { actions: new Set(), paths: [], unread: false };
  const c: Ctx = { out, cwd, home: cwd, vars: new Map(), depth: 0 };
  try {
    if (Array.isArray(command)) {
      if (SHELLS.has(base(command[0] ?? ""))) shell(String(command.at(-1) ?? ""), c);
      else if (command.length) one(unwrap(command), c, []);
    } else shell(command, c);
  } catch {
    out.unread = true;
  }
  return out;
}

/** Writing this file counts as a migration. */
export const inMigrations = (path: string): boolean => MIGRATION_DIR.test(path) && !underTemp(path);
