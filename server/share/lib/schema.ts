/**
 * Everything that may ever leave the machine, and nothing else.
 *
 * Every string in a payload is either from a closed list in this file or matches a strict pattern (a
 * random id, a salted hash, a date, a version, a public model name), so code, prompts, paths and names
 * have nowhere to go. `validatePayload` rejects unknown keys.
 *
 * The one exception is `words`: the person's own short explanation, accepted only when the payload says
 * they separately agreed to send it (`textConsent`), scrubbed before it gets here (share/scrub.ts) and
 * refused if anything address-, path- or code-like is still in it.
 *
 * This file imports nothing on purpose: server/share/lib/schema.ts is a copy of it (a test keeps them
 * equal), so the client and the collection endpoint check the same thing.
 */

export const SCHEMA_VERSION = 1;
/** Bump when what is collected changes. */
export const CONSENT_VERSION = 2; // 2: decision situation, options, strength, conditions and 24-hour outcome added
/** The second yes, for their own words. */
export const TEXT_CONSENT_VERSION = 1;
export const MAX_WORDS = 200;
export const MAX_PAYLOAD_BYTES = 1_000_000;

export const AGENTS = ["claude_code", "cursor", "codex"] as const;
export const OSES = ["darwin", "linux", "win32", "other"] as const;
export const KINDS = [
  "ask_or_proceed",
  "scope",
  "approach",
  "risk",
  "dependency",
  "testing",
  "docs",
  "error_handling",
  "naming",
  "file_placement",
  "git",
  "check_in",
  "done",
] as const;
export const STATES = ["learning", "ready", "suggests", "on", "paused"] as const;
export const EVENTS = ["session_start", "prompt_submit", "pre_tool", "post_tool", "permission_request", "pre_compact", "stop", "notification", "session_end"] as const;
export const ERROR_CODES = ["engine_timeout", "engine_error", "engine_invalid", "permission_path", "record_hook", "hourly_check", "background_check", "share_send"] as const;
export const SOURCES = ["call", "permission", "turn"] as const;
export const GUESSES = ["proceed", "check"] as const;
export const OUTCOMES = ["approved", "rejected", "kept", "changed", "reverted", "depends", "unanswered"] as const;
export const REVIEWS = ["right", "wrong"] as const;
export const TOOLS = ["Bash", "Shell", "Edit", "Write", "MultiEdit", "NotebookEdit", "Read", "Grep", "Glob", "LS", "apply_patch", "Stop", "AskUserQuestion", "ExitPlanMode", "Task", "Agent", "WebFetch", "WebSearch", "mcp", "other", "none"] as const;
export const COUNT_BUCKETS = ["0", "1", "2-3", "4-9", "10+"] as const;
export const LINE_BUCKETS = ["0", "1-10", "11-50", "51-200", "201-1000", "1000+"] as const;
export const STEP_BUCKETS = ["0", "1-5", "6-20", "21-50", "51+"] as const;
export const MINUTE_BUCKETS = ["0", "1-5", "6-30", "31-120", "121+"] as const;

// The decision record's closed lists (the same as src/persona/types.ts; a test keeps them equal).
export const TASK_TYPES = ["fix", "feature", "refactor", "test", "docs", "research", "other"] as const;
export const LANGUAGES = ["typescript", "javascript", "python", "go", "rust", "ruby", "php", "java", "swift", "other", "unknown"] as const;
export const FRAMEWORKS = ["next", "react", "vue", "svelte", "angular", "nestjs", "express", "fastify", "django", "flask", "fastapi", "rails", "laravel", "spring", "none"] as const;
export const REPO_STAGES = ["prototype", "production", "unknown"] as const;
export const FAMILIES = ["permission", "scope", "done", "approach"] as const;
/** "own" = an approach the agent worded itself (its words are never sent); "other" = a different one. */
export const OPTIONS = ["proceed", "ask", "deny", "as_asked", "smaller", "bigger", "hand_off", "verify_first", "keep_going", "extend", "new", "refactor_first", "own", "other"] as const;
export const PACES = ["immediate", "hesitated"] as const;
export const FIRM_WORDS = ["never", "always", "for_now"] as const;
export const COND_FEATURES = ["tests", "stage", "size", "deadline", "away"] as const;
export const LATER = ["kept", "edited", "reverted", "deleted"] as const;
export const LATER_BY = ["user", "agent", "both"] as const;

// ─── command shapes: a fixed vocabulary ─────────────────────────────

/** Public program names. Anything else is written "<cmd>". */
export const PROGRAMS = [
  "git", "npm", "npx", "pnpm", "yarn", "bun", "pip", "pip3", "pipx", "uv", "poetry", "cargo", "go", "rm", "rmdir", "mv", "cp", "mkdir", "touch", "ls", "cd",
  "docker", "docker-compose", "kubectl", "helm", "terraform", "make", "gh", "brew", "apt", "apt-get", "prisma", "drizzle-kit", "knex", "sequelize", "alembic",
  "rake", "rails", "flyway", "vitest", "jest", "tsc", "eslint", "prettier", "node", "deno", "python", "python3", "ruby", "bundle", "gem", "composer", "dotnet",
  "mvn", "gradle", "unlink", "trash", "cat", "grep", "rg", "find", "sed", "awk", "head", "tail", "chmod", "chown", "curl", "wget", "ssh", "scp", "rsync", "kill",
  "pytest", "echo", "pwd", "which", "tar", "zip", "unzip", "psql", "sqlite3", "redis-cli", "vercel", "ollama",
] as const;

/** The first words after a program that are part of the tool, never part of your project. */
export const SUBCOMMANDS: Record<string, readonly string[]> = {
  git: ["add", "am", "apply", "bisect", "blame", "branch", "checkout", "cherry-pick", "clean", "clone", "commit", "config", "diff", "fetch", "filter-branch", "filter-repo", "init", "log", "merge", "mv", "pull", "push", "rebase", "reflog", "remote", "reset", "restore", "revert", "rm", "show", "stash", "status", "submodule", "switch", "tag", "worktree"],
  npm: ["audit", "ci", "exec", "i", "init", "install", "link", "ls", "outdated", "publish", "run", "start", "test", "uninstall", "update", "version", "view"],
  pnpm: ["add", "audit", "dlx", "exec", "i", "install", "publish", "remove", "run", "start", "test", "update"],
  yarn: ["add", "audit", "dlx", "exec", "install", "publish", "remove", "run", "start", "test", "upgrade"],
  bun: ["add", "install", "remove", "run", "test", "update", "x"],
  pip: ["freeze", "install", "list", "show", "uninstall"],
  pip3: ["freeze", "install", "list", "show", "uninstall"],
  pipx: ["install", "run", "uninstall"],
  uv: ["add", "pip", "remove", "run", "sync"],
  poetry: ["add", "install", "publish", "remove", "run", "update"],
  cargo: ["add", "bench", "build", "check", "clippy", "fmt", "publish", "remove", "run", "test", "update"],
  go: ["build", "fmt", "get", "install", "mod", "run", "test", "vet"],
  docker: ["build", "compose", "exec", "images", "logs", "ps", "pull", "push", "rm", "rmi", "run", "stop", "system"],
  "docker-compose": ["build", "down", "exec", "logs", "ps", "up"],
  kubectl: ["apply", "create", "delete", "describe", "exec", "get", "logs", "rollout", "scale"],
  helm: ["install", "uninstall", "upgrade", "list"],
  terraform: ["apply", "destroy", "fmt", "init", "plan", "validate"],
  gh: ["api", "auth", "issue", "pr", "release", "repo", "run", "secret", "workflow"],
  brew: ["install", "uninstall", "update", "upgrade", "services", "list"],
  apt: ["install", "remove", "update", "upgrade"],
  "apt-get": ["install", "remove", "update", "upgrade"],
  prisma: ["db", "generate", "migrate", "studio"],
  "drizzle-kit": ["generate", "migrate", "push", "drop"],
  alembic: ["upgrade", "downgrade", "revision"],
  make: ["build", "test", "clean", "install", "lint", "all"],
  rails: ["db:migrate", "test", "generate", "server", "console"],
  composer: ["install", "require", "remove", "update"],
  bundle: ["add", "exec", "install", "update"],
  gem: ["install", "uninstall", "push"],
  dotnet: ["add", "build", "publish", "run", "test"],
  vercel: ["deploy", "env", "build", "dev", "logs"],
};

/** The second word, where the first one takes its own verbs. */
export const SUBSUBCOMMANDS: Record<string, readonly string[]> = {
  "npm run": ["build", "check", "dev", "format", "lint", "start", "test", "typecheck"],
  "pnpm run": ["build", "check", "dev", "format", "lint", "start", "test", "typecheck"],
  "yarn run": ["build", "check", "dev", "format", "lint", "start", "test", "typecheck"],
  "bun run": ["build", "check", "dev", "format", "lint", "start", "test", "typecheck"],
  "git stash": ["apply", "clear", "drop", "list", "pop", "push"],
  "git remote": ["add", "remove", "set-url"],
  "docker compose": ["build", "down", "exec", "logs", "ps", "up"],
  "docker system": ["prune"],
  "gh pr": ["checkout", "close", "comment", "create", "diff", "list", "merge", "review", "view"],
  "gh issue": ["close", "comment", "create", "list", "view"],
  "gh release": ["create", "delete", "list", "view"],
  "gh repo": ["clone", "create", "delete", "view"],
  "prisma migrate": ["deploy", "dev", "reset", "status"],
  "prisma db": ["push", "pull", "seed", "execute"],
  "uv pip": ["install", "uninstall"],
  "go mod": ["tidy", "init", "download"],
};

export const FLAGS = [
  "-a", "-b", "-c", "-d", "-D", "-e", "-f", "-g", "-i", "-l", "-m", "-n", "-o", "-p", "-r", "-R", "-s", "-u", "-v", "-x", "-y", "-A", "-la", "-al", "-rf", "-fr", "-am",
  "--abort", "--all", "--amend", "--build", "--cached", "--continue", "--delete", "--dry-run", "--fix", "--force", "--force-with-lease", "--frozen-lockfile",
  "--global", "--hard", "--help", "--mixed", "--no-cache", "--no-edit", "--no-ff", "--no-verify", "--oneline", "--production", "--prune", "--rebase",
  "--recursive", "--save-dev", "--set-upstream", "--soft", "--squash", "--staged", "--stat", "--tags", "--version", "--watch", "--yes",
] as const;

export const PLACEHOLDERS = ["<cmd>", "<arg>", "<path>", "<ref>", "<flag>", "<redacted>", ";"] as const;

const VOCABULARY: ReadonlySet<string> = new Set<string>([
  ...PROGRAMS,
  ...Object.values(SUBCOMMANDS).flat(),
  ...Object.values(SUBSUBCOMMANDS).flat(),
  ...FLAGS,
  ...PLACEHOLDERS,
]);
export const MAX_SHAPE_TOKENS = 30;

// ─── patterns ───────────────────────────────────────────────────────

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const HASH = /^[0-9a-f]{16}$/;
export const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}(-(alpha|beta|rc)(\.\d{1,3})?)?$/;
/** Public model families and size/quantisation tags only. A model you named yourself is sent as "other". */
export const MODEL =
  /^(qwen|llama|mistral|mixtral|gemma|phi|deepseek|codellama|codegemma|starcoder|granite|smollm|gpt-oss|devstral|codestral)(\d{1,2}(\.\d{1,2})?)?(-(coder|instruct|chat|mini|small|it))?(:(latest|e?\d{1,3}(\.\d{1,2})?[bm](-(instruct|it|chat|fp16|q\d(_[0-9a-z]{1,3}){0,2}))*))?$/;

// ─── types ──────────────────────────────────────────────────────────

export interface Install {
  id: string;
  version: string;
  os: (typeof OSES)[number];
  osMajor: number;
  nodeMajor: number;
  agents: (typeof AGENTS)[number][];
  model: string;
  daysSinceInstall: number;
  consentVersion: number;
}

export interface Counts {
  held: number;
  steered: number;
  asked: number;
  answered: number;
  sentBack: number;
  letThrough: number;
}

export interface KindDay {
  kind: (typeof KINDS)[number];
  state: (typeof STATES)[number];
  checked: number;
  right: number;
  wouldAct: number;
  /** How sure it was, in five steps from 50% to 100%: cases and how many were right. */
  buckets: { n: number; right: number }[];
}

export interface Arm {
  sessions: number;
  turns: number;
  accepted: number;
}

export interface Day {
  date: string;
  sessions: number;
  steps: number;
  /** What it did, and what it would have done while only learning. */
  done: Counts;
  would: Counts;
  kinds: KindDay[];
  rework: { turns: number; reworked: number };
  experiment: { on: Arm; off: Arm } | null;
  latency: { agent: (typeof AGENTS)[number]; event: (typeof EVENTS)[number]; n: number; p50: number; p95: number }[];
  errors: { code: (typeof ERROR_CODES)[number]; n: number }[];
  reviewAnswers: number;
}

export interface Features {
  files?: (typeof COUNT_BUCKETS)[number];
  folders?: (typeof COUNT_BUCKETS)[number];
  newFiles?: (typeof COUNT_BUCKETS)[number];
  lines?: (typeof LINE_BUCKETS)[number];
  pastCases?: (typeof COUNT_BUCKETS)[number];
  newDependency?: boolean;
  ranAfterEdit?: boolean;
  uncommitted?: boolean;
  todoLeft?: boolean;
  docsMissing?: boolean;
  rename?: boolean;
}

export interface SharedSituation {
  taskType: (typeof TASK_TYPES)[number];
  language: (typeof LANGUAGES)[number];
  framework: (typeof FRAMEWORKS)[number];
  stage: (typeof REPO_STAGES)[number];
  step: (typeof STEP_BUCKETS)[number];
  minutes: (typeof MINUTE_BUCKETS)[number];
  filesChanged: (typeof COUNT_BUCKETS)[number];
  testsRun: boolean;
  testsExist?: boolean;
  pendingFiles: (typeof COUNT_BUCKETS)[number];
  pendingLines: (typeof LINE_BUCKETS)[number];
  away: boolean;
  deadline: boolean;
}

export interface SharedChoices {
  family: (typeof FAMILIES)[number];
  agent: (typeof OPTIONS)[number];
  person: (typeof OPTIONS)[number] | null;
}

export interface SharedStrength {
  pace?: (typeof PACES)[number];
  words?: (typeof FIRM_WORDS)[number];
  repeats?: (typeof COUNT_BUCKETS)[number];
}

export interface SharedLater {
  status: (typeof LATER)[number];
  by?: (typeof LATER_BY)[number];
  lines: (typeof LINE_BUCKETS)[number];
  kept: (typeof LINE_BUCKETS)[number];
  userCommits: (typeof COUNT_BUCKETS)[number];
  agentCommits: (typeof COUNT_BUCKETS)[number];
}

export interface Words {
  reason?: string;
  condition?: string;
}

export interface Example {
  id: string;
  date: string;
  source: (typeof SOURCES)[number];
  kind: (typeof KINDS)[number];
  agent: (typeof AGENTS)[number];
  /** Salted hash of the repo; the salt stays on the machine. Null when there is no repo. */
  repo: string | null;
  tool: (typeof TOOLS)[number];
  /** A command with everything of yours replaced, e.g. "git push --force <ref> <ref>". */
  shape: string | null;
  features: Features;
  guess: (typeof GUESSES)[number] | null;
  confidence: number | null;
  outcome: (typeof OUTCOMES)[number];
  review: (typeof REVIEWS)[number] | null;
  situation?: SharedSituation;
  choices?: SharedChoices;
  strength?: SharedStrength;
  conditions?: (typeof COND_FEATURES)[number][];
  later?: SharedLater;
  overridden?: boolean;
  /** Only with `textConsent`. */
  words?: Words;
}

export interface Payload {
  schema: number;
  textConsent?: boolean;
  install: Install;
  days: Day[];
  examples: Example[];
}

// ─── validation ─────────────────────────────────────────────────────

type Check = (v: unknown, at: string) => string | null;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const object = (shape: Record<string, Check>, optional: readonly string[] = []): Check => (v, at) => {
  if (!isObj(v)) return `${at}: not an object`;
  for (const k of Object.keys(v)) if (!Object.prototype.hasOwnProperty.call(shape, k)) return `${at}: unknown field`;
  for (const [k, check] of Object.entries(shape)) {
    if (v[k] === undefined && optional.includes(k)) continue;
    const bad = check(v[k], `${at}.${k}`);
    if (bad) return bad;
  }
  return null;
};
const list = (item: Check, max: number): Check => (v, at) => {
  if (!Array.isArray(v) || v.length > max) return `${at}: not a list of at most ${max}`;
  for (let i = 0; i < v.length; i++) {
    const bad = item(v[i], `${at}[${i}]`);
    if (bad) return bad;
  }
  return null;
};
const int = (max = 1_000_000_000): Check => (v, at) => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max ? null : `${at}: not a count`);
const num = (max: number): Check => (v, at) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? null : `${at}: not a number`);
const oneOf = (values: readonly string[]): Check => (v, at) => (typeof v === "string" && values.includes(v) ? null : `${at}: not an allowed value`);
const matches = (re: RegExp, max = 64): Check => (v, at) => (typeof v === "string" && v.length <= max && re.test(v) ? null : `${at}: wrong form`);
const bool: Check = (v, at) => (typeof v === "boolean" ? null : `${at}: not yes or no`);
const nullable = (c: Check): Check => (v, at) => (v === null ? null : c(v, at));
const model: Check = (v, at) => (v === "other" ? null : matches(MODEL)(v, at));
const shape: Check = (v, at) => {
  if (typeof v !== "string" || v.length > 300) return `${at}: not a command shape`;
  const tokens = v.split(" ");
  return tokens.length <= MAX_SHAPE_TOKENS && tokens.every((t) => VOCABULARY.has(t)) ? null : `${at}: a word outside the allowed list`;
};

const install = object({
  id: matches(UUID),
  version: matches(VERSION),
  os: oneOf(OSES),
  osMajor: int(1000),
  nodeMajor: int(1000),
  agents: list(oneOf(AGENTS), AGENTS.length),
  model,
  daysSinceInstall: int(100_000),
  consentVersion: int(1000),
});

const counts = object({ held: int(), steered: int(), asked: int(), answered: int(), sentBack: int(), letThrough: int() });
const arm = object({ sessions: int(), turns: int(), accepted: int() });

const day = object({
  date: matches(DATE),
  sessions: int(),
  steps: int(),
  done: counts,
  would: counts,
  kinds: list(object({ kind: oneOf(KINDS), state: oneOf(STATES), checked: int(), right: int(), wouldAct: int(), buckets: list(object({ n: int(), right: int() }), 5) }), KINDS.length),
  rework: object({ turns: int(), reworked: int() }),
  experiment: nullable(object({ on: arm, off: arm })),
  latency: list(object({ agent: oneOf(AGENTS), event: oneOf(EVENTS), n: int(), p50: num(3_600_000), p95: num(3_600_000) }), AGENTS.length * EVENTS.length),
  errors: list(object({ code: oneOf(ERROR_CODES), n: int() }), ERROR_CODES.length),
  reviewAnswers: int(),
});

const features = object(
  {
    files: oneOf(COUNT_BUCKETS),
    folders: oneOf(COUNT_BUCKETS),
    newFiles: oneOf(COUNT_BUCKETS),
    lines: oneOf(LINE_BUCKETS),
    pastCases: oneOf(COUNT_BUCKETS),
    newDependency: bool,
    ranAfterEdit: bool,
    uncommitted: bool,
    todoLeft: bool,
    docsMissing: bool,
    rename: bool,
  },
  ["files", "folders", "newFiles", "lines", "pastCases", "newDependency", "ranAfterEdit", "uncommitted", "todoLeft", "docsMissing", "rename"],
);

/** Short plain text with nothing address-, path- or code-like left in it. */
const words: Check = (v, at) =>
  typeof v === "string" && v.length > 0 && v.length <= MAX_WORDS && !/[@\\/`{}=;|$_\n\r]/.test(v) && !/\d{5}/.test(v) && !/\p{L}\.\p{L}{2}/u.test(v) ? null : `${at}: not plain scrubbed text`;

const situation = object(
  {
    taskType: oneOf(TASK_TYPES),
    language: oneOf(LANGUAGES),
    framework: oneOf(FRAMEWORKS),
    stage: oneOf(REPO_STAGES),
    step: oneOf(STEP_BUCKETS),
    minutes: oneOf(MINUTE_BUCKETS),
    filesChanged: oneOf(COUNT_BUCKETS),
    testsRun: bool,
    testsExist: bool,
    pendingFiles: oneOf(COUNT_BUCKETS),
    pendingLines: oneOf(LINE_BUCKETS),
    away: bool,
    deadline: bool,
  },
  ["testsExist"],
);
const choices = object({ family: oneOf(FAMILIES), agent: oneOf(OPTIONS), person: nullable(oneOf(OPTIONS)) });
const strength = object({ pace: oneOf(PACES), words: oneOf(FIRM_WORDS), repeats: oneOf(COUNT_BUCKETS) }, ["pace", "words", "repeats"]);
const later = object({ status: oneOf(LATER), by: oneOf(LATER_BY), lines: oneOf(LINE_BUCKETS), kept: oneOf(LINE_BUCKETS), userCommits: oneOf(COUNT_BUCKETS), agentCommits: oneOf(COUNT_BUCKETS) }, ["by"]);
const said = object({ reason: words, condition: words }, ["reason", "condition"]);

const example = object({
  id: matches(HASH),
  date: matches(DATE),
  source: oneOf(SOURCES),
  kind: oneOf(KINDS),
  agent: oneOf(AGENTS),
  repo: nullable(matches(HASH)),
  tool: oneOf(TOOLS),
  shape: nullable(shape),
  features,
  guess: nullable(oneOf(GUESSES)),
  confidence: nullable(num(1)),
  outcome: oneOf(OUTCOMES),
  review: nullable(oneOf(REVIEWS)),
  situation,
  choices,
  strength,
  conditions: list(oneOf(COND_FEATURES), COND_FEATURES.length),
  later,
  overridden: bool,
  words: said,
}, ["situation", "choices", "strength", "conditions", "later", "overridden", "words"]);

export const MAX_DAYS = 62;
export const MAX_EXAMPLES = 5000;

const payload = object(
  {
  schema: (v, at) => (v === SCHEMA_VERSION ? null : `${at}: unknown version`),
  textConsent: bool,
  install,
  days: list(day, MAX_DAYS),
  examples: list(example, MAX_EXAMPLES),
  },
  ["textConsent"],
);

/** null when the payload is exactly what is allowed, else where it isn't (never the offending value). */
export const validatePayload = (v: unknown): string | null => {
  const bad = payload(v, "payload");
  if (bad) return bad;
  const p = v as Payload;
  // Their words travel only with the second yes.
  const at = p.textConsent === true ? -1 : p.examples.findIndex((e) => e.words !== undefined);
  return at < 0 ? null : `payload.examples[${at}].words: not agreed to`;
};
export const validateDay = (v: unknown): string | null => day(v, "day");
export const validateExample = (v: unknown): string | null => example(v, "example");
