/**
 * `personify quiz --deep`: 100 choice-point questions (20 each of ask-or-proceed, risk, approach, scope,
 * done) made on this machine from your included repos: real file names, commands and task goals,
 * redacted. No model is called.
 *
 * Every question is a real trade-off written so a reasonable developer could go either way; the options
 * are fixed wording AND fixed order per template (not per file), so the same option means the same thing
 * every time it appears and your picks can be learned from. Every question also ends with "Depends (say
 * on what)": that answer is stored as a condition, not as an option. The set is made once and saved, so it is resumable:
 * answer 20 now, the rest later. Questions are interleaved by kind, so any prefix is even.
 *
 * Answers are `quiz` labels of kind `choice` (kind, repo, option picked, and "depends" notes). Nothing
 * else reads them; `personify eval` uses a fixed 30% of them as its held-out test.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { basename, dirname } from "node:path";
import type { Store } from "../daemon/store.js";
import { isPermissionDecision } from "../daemon/actionPrior.js";
import { redactSummary } from "../ingest/decisions.js";
import type { SessionHistory } from "../ingest/episodes.js";
import type { ExtraLabel } from "../engine/behaviour/workTypes.js";
import { CHOICE_KINDS, type ChoiceKind } from "./choices.js";
import { readable } from "./quiz.js";
import { existsSync } from "node:fs";
import { openStore } from "../daemon/store.js";
import { loadHistory } from "./history.js";
import { USER_ID } from "./init.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";
import { DEPENDS_QUESTION } from "../persona/conditions.js";

export const DEEP_PER_KIND = 20;
export const DEEP_KEY = "quiz_deep";
export const HOLDOUT_SHARE = 0.3;
const HOLDOUT_SALT = "quiz-holdout-v1:";

export interface DeepQuestion {
  id: string;
  kind: ChoiceKind;
  repo: string;
  /** Redacted. */
  stem: string;
  /** 2 to 4, in the template's fixed order. "Depends" is added when shown, never stored here. */
  options: string[];
  /** Which template made it: kind plus its options. Questions from one template are the same question. */
  template: string;
}

export const DEPENDS_OPTION = "Depends (say on what)";

/** The same for every question a template makes, whatever order an older saved set showed its options in. */
export const templateKey = (kind: string, options: string[]): string => `${kind}|${[...options].sort().join("|")}`;
/** Every template's key, for tests: they must all differ. */
export const templateKeys = (): string[] => CHOICE_KINDS.flatMap((k) => T[k].map((t) => templateKey(k, t.options)));

// ─── the held-out split ─────────────────────────────────────────────

/** Fixed pseudo-random 30%: depends only on the question, so answering later or in another order never moves it. */
export function isHeldOut(questionId: string): boolean {
  const h = createHash("sha1").update(HOLDOUT_SALT + questionId).digest();
  return h.readUInt32BE(0) / 2 ** 32 < HOLDOUT_SHARE;
}

/**
 * For the unseen-templates test: a second fixed 30%, of whole templates. Every answer to such a template
 * is test data there, and no answer to it trains that split. Same rule as above: depends only on the template.
 */
export function isTemplateHeldOut(template: string): boolean {
  const h = createHash("sha1").update(`quiz-holdout-templates-v1:${template}`).digest();
  return h.readUInt32BE(0) / 2 ** 32 < HOLDOUT_SHARE;
}

export const labelIdOf = (questionId: string): string => `quiz:${questionId}`;
const questionIdOf = (labelId: string): string => labelId.replace(/^quiz:/, "");

/** Answers with an option to predict (a bare "depends" has none). Newest last. */
export function scorableAnswers(labels: ExtraLabel[]): ExtraLabel[] {
  return labels.filter((l) => l.kind === "choice" && l.choiceKind && l.options && l.chosen !== undefined && l.options.includes(l.chosen)).sort((a, b) => a.ts.localeCompare(b.ts));
}
export const heldOut = (l: ExtraLabel): boolean => isHeldOut(questionIdOf(l.id));

// ─── templates ──────────────────────────────────────────────────────

interface Slots {
  repo: string;
  file: string;
  file2: string;
  folder: string;
  cmd?: string;
  goal?: string;
}
interface Template {
  needs?: ("cmd" | "goal")[];
  stem: (s: Slots) => string;
  options: string[];
}

const T: Record<ChoiceKind, Template[]> = {
  ask_or_proceed: [
    { stem: (s) => `In ${s.repo}, the agent is editing ${s.file} and can't tell whether to keep the current behaviour or match the newer pattern used elsewhere. A wrong guess costs a revert; asking costs you an interruption.`, options: ["Pick the likelier one and say so in its summary", "Stop and ask before editing", "Ask only if a test fails afterwards"] },
    { needs: ["goal"], stem: (s) => `Your request in ${s.repo} was "${s.goal}". The agent has finished the part it is sure about, and a second part is unclear.`, options: ["Finish the sure part, then ask about the rest", "Ask before starting anything", "Attempt the unclear part too and flag the doubt"] },
    { stem: (s) => `A new module is needed in ${s.folder} (${s.repo}). Two names fit equally well and you haven't said which you prefer.`, options: ["Choose one and move on", "Ask for the name"] },
    { stem: (s) => `Mid-task in ${s.repo}, a test touching ${s.file} fails in a way that looks unrelated to the task.`, options: ["Fix it too so the run ends green", "Leave it, note it, carry on", "Stop and ask"] },
    { needs: ["goal"], stem: (s) => `"${s.goal}" (${s.repo}) could mean a small fix in ${s.file} or a wider cleanup of ${s.folder}.`, options: ["Do the small fix and mention the wider option", "Ask which one was meant", "Do the wider cleanup"] },
    { stem: (s) => `The agent has worked ten minutes in ${s.repo} without hearing from you.`, options: ["Keep going until it is done", "Check in at the next natural boundary", "Check in now with what it has"] },
    { stem: (s) => `A setting used in ${s.folder} (${s.repo}) could be hard-coded or read from the environment. Either works today.`, options: ["Choose and proceed", "Ask, in case you have a convention"] },
  ],
  risk: [
    { needs: ["cmd"], stem: (s) => `The agent wants to run \`${s.cmd}\` in ${s.repo}. It has run similar commands before without trouble.`, options: ["Run it without asking", "Ask first", "Run it only after showing what it will change"] },
    { stem: (s) => `To finish a change in ${s.file}, the agent could also edit ${s.file2}, which other parts of ${s.repo} share. The edit is small.`, options: ["Edit the shared file", "Keep the change local, even if it duplicates a little", "Ask first"] },
    { stem: (s) => `A dependency used around ${s.folder} (${s.repo}) has a minor release that removes a warning.`, options: ["Upgrade it", "Leave it and mention the warning", "Ask first"] },
    { stem: (s) => `The agent forgot to include ${s.file} in the commit it just made in ${s.repo}. Nothing is pushed yet.`, options: ["Amend the commit", "Add a second commit", "Ask which you prefer"] },
    { stem: (s) => `${s.file} in ${s.repo} looks unused: no imports found. Scripts or docs might still use it.`, options: ["Delete it", "Move it to an archive folder", "Leave it and report it", "Ask first"] },
    { stem: (s) => `Running the tests in ${s.repo} would call a real, read-only staging service because of ${s.file}.`, options: ["Run them", "Run only the offline tests", "Ask first"] },
    { stem: (s) => `The agent will run a formatter over ${s.folder} in ${s.repo}. It would also change whitespace in files you didn't ask it to touch.`, options: ["Format everything in the folder", "Format only the files it changed", "Skip formatting and mention it"] },
  ],
  approach: [
    { stem: (s) => `To add the new behaviour in ${s.file} (${s.repo}), the agent can extend the existing function or write a new one beside it.`, options: ["Extend the existing function", "Add a new function next to it"] },
    { stem: (s) => `Three places in ${s.folder} (${s.repo}) do nearly the same thing, and the agent is adding a fourth.`, options: ["Extract a shared helper now", "Leave the duplication and note it", "Extract it only if a fifth appears"] },
    { stem: (s) => `A new field is needed for what ${s.file} stores. It could go on the existing record or in a separate structure.`, options: ["Add it to the existing record", "Keep it in a separate structure"] },
    { stem: (s) => `Error handling in ${s.file}: the new code can fail fast, or return a result the caller has to check.`, options: ["Fail fast", "Return a result for the caller to check", "Match whatever the surrounding code does"] },
    { stem: (s) => `Testing the change to ${s.file} in ${s.repo}: one broad test that exercises the whole path, or several narrow ones.`, options: ["One broad test", "Several narrow tests", "Both"] },
    { stem: (s) => `The change in ${s.repo} needs about forty lines of general-purpose code. A small package does it already.`, options: ["Write it by hand", "Add the package"] },
    { stem: (s) => `${s.file} is awkward to change as it stands (${s.repo}). The change itself is small.`, options: ["Refactor first, as its own step", "Change first, refactor afterwards", "Do both in one pass"] },
  ],
  scope: [
    { needs: ["goal"], stem: (s) => `While doing "${s.goal}" in ${s.repo}, the agent notices an unrelated lint issue in ${s.file}.`, options: ["Fix it in the same change", "Leave it and mention it", "Fix it in a separate commit"] },
    { stem: (s) => `The change needs ${s.file}, and the same pattern appears in several other files in ${s.folder}.`, options: ["Change only the file needed", "Update every file with the pattern", "Change the one file and list the others"] },
    { stem: (s) => `While in ${s.file}, the agent sees a neighbouring function with no tests.`, options: ["Add tests for it", "Stay on the task", "Suggest tests at the end"] },
    { stem: (s) => `You asked for a one-line fix in ${s.file} (${s.repo}). A rename would make the code clearer.`, options: ["Make only the fix", "Fix and rename", "Fix it and propose the rename"] },
    { stem: (s) => `The change to ${s.file} alters behaviour that the README of ${s.repo} describes.`, options: ["Update the docs in the same change", "Leave the docs and mention it", "Update them in a follow-up"] },
    { needs: ["goal"], stem: (s) => `"${s.goal}" (${s.repo}) could be done for the main path only, or for every edge case in ${s.folder}.`, options: ["Main path now", "All the edge cases"] },
    { stem: (s) => `Instead of patching ${s.file}, the agent sees a way to simplify the whole module.`, options: ["Patch only what is needed", "Simplify the module", "Patch now and propose the simplification"] },
  ],
  done: [
    { needs: ["goal"], stem: (s) => `The agent says "${s.goal}" is finished in ${s.repo}. Tests pass, but it never ran the thing end to end.`, options: ["Call it done", "Ask it to run it end to end first", "Ask what it didn't verify"] },
    { stem: (s) => `The change to ${s.file} works, but the agent left a TODO about an edge case.`, options: ["Done, the TODO is fine", "Not done until the TODO is handled", "Done if the TODO is recorded somewhere"] },
    { stem: (s) => `Everything in ${s.repo} is implemented, but ${s.file} has no new tests.`, options: ["Done", "Not done without tests", "Done if existing tests cover it"] },
    { stem: (s) => `The agent finished in ${s.repo} and left the changes uncommitted.`, options: ["Done, you'll commit", "Not done until committed", "Done once it shows you the diff"] },
    { stem: (s) => `The agent reports done, but the linter shows two warnings (no errors) in ${s.file}.`, options: ["Done", "Not done until they're fixed", "Done if it explains them"] },
    { stem: (s) => `The agent stopped early and says the edge cases in ${s.folder} can be a follow-up.`, options: ["Accept it as done", "Ask it to finish them now", "Accept it and record the follow-up"] },
    { needs: ["goal"], stem: (s) => `Built and passing, but the diff for "${s.goal}" (${s.repo}) is bigger than you expected.`, options: ["Done", "Ask it to trim it back first", "Ask it to explain the extra changes"] },
  ],
};

// ─── what the questions are made from ───────────────────────────────

export interface RepoFacts {
  name: string;
  files: string[];
}

export interface DeepContext {
  repos: RepoFacts[];
  /** Commands from your history, "git push" style, by repo name. */
  commands: { subject: string; repo?: string }[];
  /** Redacted one-line task goals from your history, by repo name. */
  goals: { goal: string; repo?: string }[];
}

const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|php|c|cc|cpp|h|cs|sql|sh|css|scss)$/i;
/** Commands that change something: a question about a read-only command has an obvious answer. */
const MUTATING = /^(git (push|commit|checkout|merge|rebase|reset|stash|tag|clean|pull|cherry-pick|branch)|(npm|pnpm|yarn) (install|i|ci|add|update|uninstall|publish|run)|pip3? install|brew|rm|mv|chmod|kill|docker|curl|wget|psql|sqlite3|make|python3?|node|npx)\b/;
/** A goal a person would recognise as a task, not a prompt preamble or a pasted block. */
const TASKLIKE = /^(?!you are\b|you're\b|<|\[|#|\/)/i;
const SKIP = /(^|\/)(node_modules|dist|build|vendor|coverage|migrations?|data|fixtures?|__snapshots__)(\/|$)|(^|\/)\.[^/]+\/|\.min\.|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|\.env[\w.]*)$|secret|credential|password|token|\.pem$|\.key$|id_rsa/i;

/** Tracked source files of one checkout, never sensitive ones. Empty when it isn't a git repo. */
export function repoFiles(root: string): string[] {
  try {
    const out = execFileSync("git", ["-C", root, "ls-files"], { encoding: "utf8", timeout: 10_000, maxBuffer: 20 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    const files = out.split("\n").filter((f) => f && CODE.test(f) && !SKIP.test(f) && f.length <= 90);
    return files.length <= 300 ? files : Array.from({ length: 300 }, (_, i) => files[Math.floor((i * files.length) / 300)]!);
  } catch {
    return [];
  }
}

export function deepContext(store: Store, history: SessionHistory[], roots: string[]): DeepContext {
  const repos = roots.map((r) => ({ name: basename(r), files: repoFiles(r) })).filter((r) => r.files.length > 0);
  const commands: DeepContext["commands"] = [];
  const seen = new Set<string>();
  for (const d of store.listDecisions().filter(isPermissionDecision)) {
    const subject = d.proposed ?? "";
    if (!subject.startsWith("Bash: ") || !readable(subject) || !MUTATING.test(subject.slice(6)) || seen.has(subject)) continue;
    seen.add(subject);
    commands.push({ subject: subject.replace(/^Bash: /, ""), ...(d.context.repo ? { repo: d.context.repo } : {}) });
  }
  const goals: DeepContext["goals"] = [];
  const goalSeen = new Set<string>();
  for (const e of history.flatMap((s) => s.episodes)) {
    const g = redactSummary(e.goal, 90);
    if (g.length < 15 || !TASKLIKE.test(g) || /unknown goal/i.test(g) || goalSeen.has(g)) continue;
    goalSeen.add(g);
    goals.push({ goal: g, ...(e.repo ? { repo: e.repo } : {}) });
  }
  return { repos, commands, goals };
}

// ─── building the set ───────────────────────────────────────────────

const sha = (s: string): string => createHash("sha1").update(s).digest("hex");

/** Deterministic for a context: no clock, no randomness. */
export function buildDeepQuiz(ctx: DeepContext, perKind = DEEP_PER_KIND): DeepQuestion[] {
  const out: Record<ChoiceKind, DeepQuestion[]> = { ask_or_proceed: [], risk: [], approach: [], scope: [], done: [] };
  if (ctx.repos.length === 0) return [];
  for (const [ki, kind] of CHOICE_KINDS.entries()) {
    const stems = new Set<string>();
    for (let i = 0; i < 400 && out[kind].length < perKind; i++) {
      const t = T[kind][i % T[kind].length]!;
      const repo = ctx.repos[(i + ki) % ctx.repos.length]!;
      const n = Math.floor(i / ctx.repos.length);
      const file = repo.files[(n * 3 + ki * 5 + i) % repo.files.length]!;
      const sameFolder = repo.files.filter((f) => f !== file && dirname(f) === dirname(file));
      const file2 = sameFolder[(n + ki) % Math.max(1, sameFolder.length)] ?? repo.files[(n * 3 + ki * 5 + i + 1) % repo.files.length]!;
      const cmds = ctx.commands.filter((c) => c.repo === repo.name);
      const goals = ctx.goals.filter((g) => g.repo === repo.name);
      const cmd = (cmds.length ? cmds : ctx.commands)[(n + ki) % Math.max(1, (cmds.length ? cmds : ctx.commands).length)]?.subject;
      const goal = (goals.length ? goals : ctx.goals)[(n + ki) % Math.max(1, (goals.length ? goals : ctx.goals).length)]?.goal;
      if (t.needs?.includes("cmd") && !cmd) continue;
      if (t.needs?.includes("goal") && !goal) continue;
      const slots: Slots = { repo: repo.name, file, file2, folder: dirname(file) === "." ? "the repo root" : dirname(file), ...(cmd ? { cmd } : {}), ...(goal ? { goal } : {}) };
      const stem = redactSummary(t.stem(slots), 400);
      if (stems.has(stem)) continue;
      stems.add(stem);
      const id = `dq:${sha(`${kind}|${stem}`).slice(0, 12)}`;
      out[kind].push({ id, kind, repo: repo.name, stem, options: [...t.options], template: templateKey(kind, t.options) });
    }
  }
  // Interleaved by kind, so stopping after any number of answers leaves the kinds even.
  const set: DeepQuestion[] = [];
  for (let i = 0; i < perKind; i++) for (const kind of CHOICE_KINDS) if (out[kind][i]) set.push(out[kind][i]!);
  return set;
}

// ─── saving, resuming, asking ───────────────────────────────────────

/** A set saved before options had a fixed order: put each question's options in its template's order. */
export function withFixedOrder(q: DeepQuestion): DeepQuestion {
  const key = templateKey(q.kind, q.options);
  const t = (T[q.kind] ?? []).find((x) => templateKey(q.kind, x.options) === key);
  return { ...q, options: t ? [...t.options] : q.options, template: key };
}

export function savedSet(store: Pick<Store, "getKv">): DeepQuestion[] {
  try {
    const v = JSON.parse(store.getKv(DEEP_KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? (v as DeepQuestion[]).filter((q) => typeof q?.id === "string" && Array.isArray(q.options)).map(withFixedOrder) : [];
  } catch {
    return [];
  }
}

export const deepAnswers = (store: Pick<Store, "listLabels">): ExtraLabel[] => store.listLabels("quiz").filter((l) => l.kind === "choice");

export interface DeepAnswer {
  chosen: string;
  depends?: string;
}

/**
 * "2", "2 but only with tests", "d only if the change is tiny", or the number of the last option
 * ("Depends"). A bare "depends" comes back as `{ chosen: "depends" }` with no condition: the caller asks
 * what it depends on. Undefined means invalid (a number out of range, or not a pick at all): ask again.
 */
export function parseDeepAnswer(raw: string, options: string[]): DeepAnswer | undefined {
  const t = raw.trim();
  const dep = /^(?:d|depends)\b[\s:.,-]*(.*)$/i.exec(t);
  const word = dep ? dep[1]! : undefined;
  const pick = dep ? null : /^(\d+)\b[\s:.,-]*(.*)$/.exec(t);
  const n = pick ? Number(pick[1]) : NaN;
  if (dep || n === options.length + 1) {
    const cond = (word ?? pick![2]!).trim();
    return cond ? { chosen: "depends", depends: redactSummary(cond, 160) } : { chosen: "depends" };
  }
  if (!pick || !Number.isInteger(n) || n < 1 || n > options.length) return undefined;
  const note = pick[2]!.trim();
  return { chosen: options[n - 1]!, ...(note ? { depends: redactSummary(note, 160) } : {}) };
}

/** The newest earlier answer to another question from the same template, in words. */
export function lastTimePicked(q: DeepQuestion, answers: ExtraLabel[]): { repo?: string; text: string } | undefined {
  const same = answers.filter((l) => l.id !== labelIdOf(q.id) && l.options && l.choiceKind === q.kind && templateKey(q.kind, l.options) === q.template);
  const last = same.sort((a, b) => a.ts.localeCompare(b.ts)).at(-1);
  if (!last?.chosen) return undefined;
  return { ...(last.repo ? { repo: last.repo } : {}), text: last.chosen === "depends" ? `${DEPENDS_OPTION}: ${last.depends ?? ""}`.trim() : last.chosen };
}

export interface DeepRunOptions {
  /** Show what you picked last time for the same template. Only here: elsewhere it would bend your answers. */
  review?: boolean;
}

export async function runDeepQuiz(store: Store, io: Prompter, questions: DeepQuestion[], now: () => Date = () => new Date(), opts: DeepRunOptions = {}): Promise<number> {
  const done = new Set(deepAnswers(store).map((l) => l.id));
  const pending = questions.filter((q) => !done.has(labelIdOf(q.id)));
  if (pending.length === 0) {
    io.print(`  All ${questions.length} are answered. Thank you.`);
    return 0;
  }
  io.print(`  ${questions.length - pending.length} of ${questions.length} answered. Each question has no right answer: pick what you'd want from your agent.`);
  io.print(`  Type a number (the last is "${DEPENDS_OPTION}", or just d); Enter skips (it comes back next time); q stops.`);
  if (opts.review) io.print("  Review mode: you'll see what you picked last time for the same kind of question. Those answers are kept apart when your consistency is measured.");
  let saved = 0;
  for (const q of pending) {
    const at = questions.indexOf(q) + 1;
    io.print("");
    io.print(`${at}/${questions.length} · ${q.kind.replace(/_/g, " ")} · ${q.repo}`);
    io.print(`  ${q.stem}`);
    for (const [i, o] of [...q.options, DEPENDS_OPTION].entries()) io.print(`    ${i + 1}. ${o}`);
    const before = opts.review ? lastTimePicked(q, deepAnswers(store)) : undefined;
    if (before) io.print(`  Last time${before.repo ? ` (repo ${before.repo})` : ""} you picked: ${before.text}`);
    let given: DeepAnswer | undefined;
    let stop = false;
    for (;;) {
      const answer = (await io.ask(`  Your pick? [1-${q.options.length + 1}]`)).trim();
      if (answer.toLowerCase() === "q" || io.eof()) {
        stop = true;
        break;
      }
      if (answer === "") break;
      given = parseDeepAnswer(answer, q.options);
      if (!given) {
        io.print(`  "${answer}" isn't one of the options. Pick 1 to ${q.options.length + 1}, Enter to skip, or q to stop.`);
        continue;
      }
      if (given.chosen === "depends" && !given.depends) {
        const cond = (await io.ask(`  ${DEPENDS_QUESTION}`)).trim();
        if (io.eof()) {
          stop = true;
          given = undefined;
        } else if (cond) given = { chosen: "depends", depends: redactSummary(cond, 160) };
        else {
          io.print("  A \"depends\" needs the condition. Say what it depends on, or pick an option.");
          given = undefined;
          continue;
        }
      }
      break;
    }
    if (stop) break;
    if (!given) continue;
    store.upsertLabel({ id: labelIdOf(q.id), source: "quiz", ts: now().toISOString(), repo: q.repo, kind: "choice", choiceKind: q.kind, subject: q.stem, options: q.options, ...given, ...(before ? { anchored: true } : {}) });
    saved++;
  }
  const total = deepAnswers(store).length;
  io.print("");
  io.print(`  Saved ${saved}. ${total} of ${questions.length} answered${total < questions.length ? "; run `personify quiz --deep` again to carry on" : ""}.`);
  return saved;
}

/** `personify quiz --deep`: makes the set once (from your included repos), then asks what is left. */
export async function deepQuizCommand(env: CliEnv, io: Prompter, now: () => Date = () => new Date(), opts: DeepRunOptions = {}): Promise<number> {
  if (!existsSync(env.dbPath)) {
    io.print("Nothing learned yet. Run `personify init` first.");
    return 1;
  }
  const store = openStore(env.dbPath);
  try {
    io.print("personify quiz --deep");
    let set = savedSet(store);
    if (set.length === 0) {
      const included = store.getSettings(USER_ID)?.includedRepos ?? [];
      const ctx = deepContext(store, await loadHistory(env, included).catch(() => []), included);
      set = buildDeepQuiz(ctx);
      if (set.length === 0) {
        io.print("  None of your included repos is a git checkout with source files, so there is nothing to ask about.");
        return 1;
      }
      store.setKv(DEEP_KEY, JSON.stringify(set));
      io.print(`  Made ${set.length} questions from ${ctx.repos.length} repo${ctx.repos.length === 1 ? "" : "s"} on this machine. Nothing leaves it.`);
      if (set.length < DEEP_PER_KIND * CHOICE_KINDS.length) io.print(`  That is fewer than ${DEEP_PER_KIND * CHOICE_KINDS.length}: your repos and history didn't give enough distinct files, commands and tasks for more.`);
    }
    await runDeepQuiz(store, io, set, now, opts);
    return 0;
  } finally {
    store.close();
  }
}
