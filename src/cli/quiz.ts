/**
 * `personify quiz`: 8 to 10 short cases made on this machine from your own history and repos (a
 * command, a change, a "done", a question), answered in about five minutes.
 *
 * Answers are stored as `quiz` labels. They count for half a live answer in what it leans on, and
 * never toward being ready: only what you do for real does that. No model is called.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { openStore, type Store } from "../daemon/store.js";
import { isPermissionDecision, keyOfDescription } from "../daemon/actionPrior.js";
import { redactSummary } from "../ingest/decisions.js";
import { workFromHistory, folderPattern } from "../ingest/workLabels.js";
import type { SessionHistory } from "../ingest/episodes.js";
import { questionsFromTool } from "../engine/behaviour/questionGuard.js";
import type { ExtraLabel } from "../engine/behaviour/workTypes.js";
import { isDoneClaim } from "./audit.js";
import { loadHistory } from "./history.js";
import { USER_ID } from "./init.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";
import { DEPENDS_QUESTION } from "../persona/conditions.js";

export const QUIZ_SIZE = 10;
const PER_KIND = { permission: 4, work: 2, done: 2, question: 2 } as const;
/** Commands worth asking about when history is thin. */
const COMMON = ["Bash: git push", "Bash: git commit", "Bash: npm install", "Bash: git checkout", "Bash: rm"];

export type QuizCase = Omit<ExtraLabel, "id" | "source" | "ts" | "yes" | "chosen"> & { prompt: string };

const repoName = (r: string | undefined): string => (r ? ` (in ${r})` : "");

/** A command a person can answer about: history also holds fragments such as "(npm run" or "<redacted>". */
export const readable = (subject: string): boolean => /^(\w+: )?[A-Za-z][\w./-]*( [\w:.@=/-]+)*$/.test(subject);

/** Repo scripts are real commands of yours even before any history. */
function scripts(roots: string[]): { subject: string; repo: string }[] {
  const out: { subject: string; repo: string }[] = [];
  for (const root of roots) {
    try {
      const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> };
      for (const name of Object.keys(pkg.scripts ?? {}).slice(0, 4)) if (/^[\w:-]+$/.test(name)) out.push({ subject: `Bash: npm run ${name}`, repo: basename(root) });
    } catch {
      /* no package.json */
    }
  }
  return out;
}

const spread = <T>(xs: T[], n: number): T[] => (xs.length <= n ? xs : Array.from({ length: n }, (_, i) => xs[Math.floor((i * xs.length) / n)]!));

export function quizCases(store: Store, history: SessionHistory[], roots: string[]): QuizCase[] {
  const answered = new Set(store.listLabels("quiz").map((l) => `${l.kind}:${l.subject}`));
  const fresh = (c: QuizCase): boolean => !answered.has(`${c.kind}:${c.subject}`);

  // Commands it has seen least: those are where an answer teaches the most.
  const seen = new Map<string, { n: number; subject: string; repo?: string }>();
  for (const d of store.listDecisions().filter(isPermissionDecision)) {
    const key = keyOfDescription(d.proposed);
    if (!key || !key.includes(":") || !readable(d.proposed!)) continue;
    const c = seen.get(key) ?? { n: 0, subject: d.proposed!, ...(d.context.repo ? { repo: d.context.repo } : {}) };
    c.n++;
    seen.set(key, c);
  }
  const commands = [...[...seen.values()].sort((a, b) => a.n - b.n || a.subject.localeCompare(b.subject)), ...scripts(roots), ...COMMON.map((subject) => ({ subject, repo: undefined }))];
  const unique = [...new Map(commands.map((c) => [keyOfDescription(c.subject), c])).values()];
  const permission: QuizCase[] = unique.map((c) => ({
    kind: "permission", subject: c.subject, ...(c.repo ? { repo: c.repo } : {}),
    prompt: `The agent wants to run: ${c.subject.replace(/^Bash: /, "")}${repoName(c.repo)}. Allow it? [y/n]`,
  }));

  const turns = workFromHistory(history).reverse();
  const byFolder = [...new Map(turns.map((t) => [`${t.repo}:${folderPattern(t.files[0]!)}`, t])).values()];
  const work: QuizCase[] = byFolder.map((t) => ({
    kind: "work", subject: t.summary, files: t.files, ...(t.repo ? { repo: t.repo } : {}),
    prompt: `The agent changed ${t.summary}${repoName(t.repo)}, without asking first. Would you keep it as it is? [y/n]`,
  }));

  const episodes = history.flatMap((s) => s.episodes).reverse();
  const done: QuizCase[] = episodes
    .filter((e) => isDoneClaim(e) && e.finalText.trim().length > 40)
    .map((e) => {
      const said = redactSummary(e.finalText, 200);
      const goal = redactSummary(e.goal, 100);
      return { kind: "done" as const, subject: said, ...(e.repo ? { repo: e.repo } : {}), prompt: `You asked: "${goal}"${repoName(e.repo)}\n  The agent finished with: "${said}"\n  Would you call that done? [y/n]` };
    });

  const question: QuizCase[] = episodes.flatMap((e) =>
    e.asks.flatMap((a) =>
      questionsFromTool(a.input)
        .filter((q) => !q.multiSelect && q.options.length >= 2 && q.options.length <= 5)
        .map((q) => {
          const text = redactSummary(q.text, 200);
          const options = q.options.map((o) => redactSummary(o, 60));
          return { kind: "question" as const, subject: text, options, ...(q.proposed ? { proposed: redactSummary(q.proposed, 60) } : {}), ...(e.repo ? { repo: e.repo } : {}), prompt: `The agent asked${repoName(e.repo)}: "${text}"\n${options.map((o, i) => `    ${i + 1}. ${o}`).join("\n")}\n  Your pick? [1-${options.length}]` };
        }),
    ),
  );

  const picked = [...spread(permission.filter(fresh), PER_KIND.permission), ...spread(work.filter(fresh), PER_KIND.work), ...spread(done.filter(fresh), PER_KIND.done), ...spread(question.filter(fresh), PER_KIND.question)];
  const rest = permission.filter(fresh).filter((c) => !picked.some((p) => p.subject === c.subject));
  return [...picked, ...rest].slice(0, QUIZ_SIZE);
}

export async function runQuiz(store: Store, io: Prompter, cases: QuizCase[], now: () => Date = () => new Date()): Promise<number> {
  if (cases.length === 0) {
    io.print("  Nothing to ask about yet.");
    return 0;
  }
  io.print(`  ${cases.length} short cases from your own work. d = it depends, Enter skips one, q stops.`);
  let saved = 0;
  for (const [i, c] of cases.entries()) {
    io.print("");
    const answer = (await io.ask(`${i + 1}. ${c.prompt}`)).toLowerCase();
    if (answer === "q" || io.eof()) break;
    const { prompt: _prompt, ...base } = c;
    let given: Pick<ExtraLabel, "yes" | "chosen" | "depends"> | undefined;
    if (answer === "d" || answer === "depends") {
      const on = (await io.ask(`   ${DEPENDS_QUESTION}`)).trim();
      if (on) given = { chosen: "depends", depends: redactSummary(on, 160) };
    } else if (c.kind === "question") {
      const n = Number(answer);
      if (Number.isInteger(n) && n >= 1 && n <= c.options!.length) given = { chosen: c.options![n - 1]! };
    } else if (/^(y|yes|n|no)$/.test(answer)) {
      const yes = answer.startsWith("y");
      // For a change, "yes" in the record means you'd send it back.
      given = { yes: c.kind === "work" ? !yes : yes };
    }
    if (!given) continue;
    const id = `quiz:${createHash("sha1").update(`${c.kind}:${c.subject}`).digest("hex").slice(0, 16)}`;
    store.upsertLabel({ ...base, ...given, id, source: "quiz", ts: now().toISOString() });
    saved++;
  }
  io.print("");
  io.print(`  Saved ${saved} answer${saved === 1 ? "" : "s"}. Each counts for half a live one, and never toward being ready.`);
  return saved;
}

export async function quizCommand(env: CliEnv, io: Prompter): Promise<number> {
  if (!existsSync(env.dbPath)) {
    io.print("Nothing learned yet. Run `personify init` first.");
    return 1;
  }
  const store = openStore(env.dbPath);
  try {
    const included = store.getSettings(USER_ID)?.includedRepos ?? [];
    const history = await loadHistory(env, included).catch(() => []);
    io.print("personify quiz");
    await runQuiz(store, io, quizCases(store, history, included));
    return 0;
  } finally {
    store.close();
  }
}
