/**
 * The situation a decision was made in, and the options there were, worked out on this machine by plain
 * rules: no model, nothing sent anywhere.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { V3Record } from "../v3/record.js";
import type { DecisionKind } from "../v3/taxonomy.js";
import { FAMILY_OPTIONS, type Choices, type Family, type FirmWord, type Framework, type Language, type Stage, type TaskType } from "./types.js";

// ─── from the prompt ────────────────────────────────────────────────

const TASKS: [TaskType, RegExp][] = [
  ["fix", /\b(fix|bug|broken|crash(es|ing)?|error|fail(s|ed|ing|ure)?|regression|not working|doesn'?t work)\b/i],
  ["refactor", /\b(refactor|clean ?up|simplify|rename|restructure|reorgani[sz]e|extract|dedupe)\b/i],
  ["docs", /\b(docs?|readme|documentation|changelog|docstrings?|comments?)\b/i],
  ["test", /\b(tests?|coverage|spec)\b/i],
  ["research", /\b(why|how (does|do|is)|explain|investigate|look into|find out|research|compare|what (is|does|are))\b/i],
  ["feature", /\b(add|build|implement|create|support|make|introduce|new|ship|write)\b/i],
];

/** The first rule that matches, in order: "fix the failing test" is a fix. */
export const taskTypeOf = (prompt: string): TaskType => TASKS.find(([, re]) => re.test(prompt.slice(0, 600)))?.[0] ?? "other";

const DEADLINE = /\b(deadline|urgent(ly)?|asap|today|tonight|eod|by (monday|tuesday|wednesday|thursday|friday|tomorrow)|demo tomorrow|rush|quick(ly)?|hurry|launch(ing)? (today|tomorrow))\b/i;
export const hasDeadline = (prompt: string): boolean => DEADLINE.test(prompt);

/** What the prompt itself says about the kind of work this is. */
export function stageInPrompt(prompt: string): Stage | undefined {
  if (/\b(prototype|throwaway|throw-away|spike|proof of concept|poc|just a demo|hacky|experiment)\b/i.test(prompt)) return "prototype";
  if (/\b(production|prod|release|customers?|live users)\b/i.test(prompt)) return "production";
  return undefined;
}

/** "never", "always", "for now": how firmly it was said. */
export function firmWord(text: string): FirmWord | undefined {
  if (/\b(for now|just this once|this time|for this one|temporarily)\b/i.test(text)) return "for_now";
  if (/\bnever\b|\bdon'?t ever\b/i.test(text)) return "never";
  if (/\balways\b|\bevery time\b/i.test(text)) return "always";
  return undefined;
}

// ─── from the repo's files ──────────────────────────────────────────

export interface RepoFacts {
  language: Language;
  framework: Framework;
  testsExist?: boolean;
  stage: Stage;
}

export const UNKNOWN_FACTS: RepoFacts = { language: "unknown", framework: "none", stage: "unknown" };

const read = (file: string): string => {
  try {
    return statSync(file).size <= 200_000 ? readFileSync(file, "utf8") : "";
  } catch {
    return "";
  }
};

const JS_FRAMEWORKS: [string, Framework][] = [["next", "next"], ["react", "react"], ["vue", "vue"], ["svelte", "svelte"], ["@angular/core", "angular"], ["@nestjs/core", "nestjs"], ["express", "express"], ["fastify", "fastify"]];

/** Names of files at the top of the repo, and dependency names from its manifest. Only for repos you included. */
export function repoFacts(root: string): RepoFacts {
  let names: Set<string>;
  try {
    names = new Set(readdirSync(root));
  } catch {
    return UNKNOWN_FACTS;
  }
  const has = (...f: string[]): boolean => f.some((x) => names.has(x));
  let pkg: { version?: string; scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {};
  if (has("package.json")) {
    try {
      pkg = JSON.parse(read(join(root, "package.json"))) as typeof pkg;
    } catch {
      pkg = {};
    }
  }
  const python = has("pyproject.toml", "requirements.txt", "setup.py", "Pipfile");
  const language: Language = has("package.json")
    ? has("tsconfig.json") || pkg.devDependencies?.typescript ? "typescript" : "javascript"
    : python ? "python"
    : has("go.mod") ? "go"
    : has("Cargo.toml") ? "rust"
    : has("Gemfile") ? "ruby"
    : has("composer.json") ? "php"
    : has("pom.xml", "build.gradle", "build.gradle.kts") ? "java"
    : has("Package.swift") ? "swift"
    : "unknown";
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  let framework: Framework = JS_FRAMEWORKS.find(([d]) => d in deps)?.[1] ?? "none";
  if (framework === "none" && python) {
    const m = (read(join(root, "requirements.txt")) + read(join(root, "pyproject.toml"))).toLowerCase();
    framework = (["django", "fastapi", "flask"] as const).find((f) => m.includes(f)) ?? "none";
  }
  if (framework === "none" && language === "ruby" && /\brails\b/.test(read(join(root, "Gemfile")))) framework = "rails";
  const script = pkg.scripts?.test;
  const testsExist = has("test", "tests", "spec", "__tests__", "pytest.ini") || (script !== undefined && !/no test specified/.test(script));
  const ci = has(".gitlab-ci.yml") || existsSync(join(root, ".github", "workflows"));
  const stage: Stage = /(^|[-_.])(proto(type)?|spike|poc|demo|sandbox|experiment|scratch|playground|hackathon)([-_.]|$)/i.test(basename(root))
    ? "prototype"
    : ci && (has("Dockerfile", "vercel.json", "fly.toml", "Procfile") || /^[1-9]\d*\./.test(pkg.version ?? ""))
      ? "production"
      : "unknown";
  return { language, framework, testsExist, stage };
}

// ─── the options there were ─────────────────────────────────────────

export function familyOf(kind: DecisionKind): Family {
  if (kind === "scope") return "scope";
  if (kind === "done") return "done";
  if (kind === "approach" || kind === "file_placement" || kind === "naming" || kind === "error_handling") return "approach";
  return "permission";
}

export interface ActionHint {
  /** The tool wrote a new file. */
  created?: boolean;
  rename?: boolean;
  /** Approaches the agent named itself, redacted. The first is the one it leans to. */
  named?: string[];
  /** The turn changed noticeably more than usual. */
  wide?: boolean;
}

export function choicesFor(kind: DecisionKind, hint: ActionHint = {}): Choices {
  if (hint.named?.length) return { family: "approach", offered: hint.named.slice(0, 6), agent: hint.named[0]! };
  const family = familyOf(kind);
  const agent =
    family === "permission" ? "proceed" : family === "done" ? "hand_off" : family === "scope" ? (hint.wide ? "bigger" : "as_asked") : hint.rename ? "refactor_first" : hint.created ? "new" : "extend";
  return { family, offered: [...FAMILY_OPTIONS[family]], agent };
}

/**
 * Which option the person ended up with, from what they did. `words` is what they said (a correction, a
 * review answer); it is only matched, never kept. Undefined when their reaction doesn't say which.
 */
export function personOption(r: Pick<V3Record, "choice" | "alt" | "choices">, words = "", interrupted = false): string | undefined {
  const c = r.choices;
  if (!c || (r.choice !== "proceed" && r.choice !== "check")) return undefined;
  if (r.choice === "proceed") return c.agent;
  const said = `${r.alt ?? ""} ${words}`.toLowerCase();
  if (c.family === "permission") {
    if (/\bask (me )?first\b|\bask me\b/.test(said)) return "ask";
    if (interrupted || /\b(don'?t|do not|never|stop|no)\b/.test(said)) return "deny";
    return "ask";
  }
  if (c.family === "scope") {
    if (/\b(smaller|only|just|too much|too big|revert|undo|less|simpler)\b/.test(said)) return "smaller";
    if (/\b(also|as well|too\b|bigger|more|all of)\b/.test(said)) return "bigger";
    return undefined;
  }
  if (c.family === "done") return /\b(test|run|verify|check|try it|end to end)\b/.test(said) ? "verify_first" : "keep_going";
  if (/\brefactor\b/.test(said)) return "refactor_first";
  if (/\b(existing|reuse|extend|use the)\b/.test(said)) return "extend";
  if (/\b(new|separate|from scratch)\b/.test(said)) return "new";
  return undefined;
}

/** The record with the person's option set (or cleared) to match its choice. */
export function withPersonOption(r: V3Record, words = "", interrupted = false): V3Record {
  if (!r.choices) return r;
  const { person: _p, ...rest } = r.choices;
  const person = personOption(r, words, interrupted);
  return { ...r, choices: { ...rest, ...(person ? { person } : {}) } };
}
