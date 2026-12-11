/**
 * `personify me`: how this person decides, as it stands, from their own records and nothing else. One line
 * per kind of decision in plain words, each with the number of decisions behind it. Read on this machine
 * and printed; nothing here is sent anywhere.
 */
import { existsSync } from "node:fs";
import type { CliEnv } from "../cli/env.js";
import { openSnapshotStore } from "../daemon/store.js";
import type { RedLine } from "../shared/schema.js";
import { wrapText } from "../ui/style.js";
import { HABIT_YOU, plural, UI, UI_KINDS, type UiKind } from "../ui/words.js";
import { isTrainable, loadRecords, OPT_CHECK, OPT_PROCEED, type V3Record } from "../v3/record.js";
import type { DecisionKind } from "../v3/taxonomy.js";
import { factsOf, type Facts } from "./conditions.js";
import type { CondFeature } from "./types.js";

/** Below this many decisions a kind gets no line of its own. */
export const ME_MIN = 5;
const FIRM_N = 10;
const FIRM_SHARE = 0.85;
const LEAN_SHARE = 0.65;

/** The other side of HABIT_YOU: what it means when they let it stand. */
const LET_YOU: Record<DecisionKind, string> = {
  ask_or_proceed: "let it go ahead without asking",
  scope: "let it decide how far a change goes",
  approach: "let it pick the approach",
  risk: "let steps like these through",
  dependency: "let it add or change dependencies",
  testing: "let it decide what to test and run",
  docs: "let it change docs without asking",
  error_handling: "let it choose how failures are handled",
  naming: "let it choose names",
  file_placement: "let it choose where new files go",
  git: "let it make git changes like this",
  check_in: "let it carry on without checking in",
  done: "accept its work when it says it's done",
};

/** What can make one case different, as said after "not". */
const EXCEPTIONS: Record<CondFeature, [value: string, words: string][]> = {
  stage: [["prototype", "on prototypes"], ["production", "on production code"]],
  tests: [["yes", "where tests exist"], ["no", "where there are no tests"]],
  size: [["large", "on large changes"], ["small", "on small changes"]],
  deadline: [["yes", "under a deadline"]],
  away: [["yes", "while you're away"]],
};

const DEPENDS_ON: Record<CondFeature, string> = { tests: "tests", stage: "prototype or production", size: "change size", deadline: "deadlines", away: "whether you're there" };

const RED: Record<Extract<RedLine, { kind: "action" }>["action"], string> = {
  credential_access: "credentials",
  delete_files: "deleting files",
  force_push: "force pushes",
  db_migration: "migrations",
  rewrite_history: "rewriting history",
  add_dependency: "new dependencies",
};

const mostly = (rs: V3Record[]): { check: boolean; agreeing: number } => {
  const checks = rs.filter((r) => r.choice === OPT_CHECK).length;
  const check = checks * 2 >= rs.length;
  return { check, agreeing: check ? checks : rs.length - checks };
};

/** Cases that go the other way, but only along something they themselves said it depends on. */
function exceptions(decided: V3Record[], named: CondFeature[], check: boolean): string[] {
  const facts: [V3Record, Facts][] = decided.map((r) => [r, factsOf(r.situation)]);
  return named.flatMap((f) =>
    EXCEPTIONS[f].flatMap(([value, words]) => {
      const rs = facts.filter(([, x]) => x[f] === value).map(([r]) => r);
      const other = rs.filter((r) => r.choice === (check ? OPT_PROCEED : OPT_CHECK)).length;
      return rs.length >= 3 && other * 3 >= rs.length * 2 ? [`not ${words} (${other} of ${rs.length})`] : [];
    }),
  );
}

/** One kind's sentence, or undefined when there is too little to say anything. */
function sentence(kind: DecisionKind, records: V3Record[]): string | undefined {
  const decided = records.filter(isTrainable);
  if (decided.length < ME_MIN) return undefined;
  const { check, agreeing } = mostly(decided);
  const share = agreeing / decided.length;
  const named = [...new Set(records.flatMap((r) => r.condition?.features ?? []))];
  const parts: string[] = [];
  if (share < LEAN_SHARE) {
    parts.push(`It varies: you ${check ? HABIT_YOU[kind] : LET_YOU[kind]} in ${agreeing} of ${decided.length}.`);
  } else {
    const but = exceptions(decided, named, check);
    const firm = decided.length >= FIRM_N && share >= FIRM_SHARE;
    parts.push(`You ${[check ? HABIT_YOU[kind] : LET_YOU[kind], ...but].join("; ")}.`, `${firm ? "Firm" : "Leaning"} (${agreeing} of ${decided.length}).`);
  }
  if (named.length) parts.push(`It depends on: ${named.map((f) => DEPENDS_ON[f]).join(", ")}.`);
  // A day later is its own signal: what they let through and then took back.
  const through = decided.filter((r) => r.choice === OPT_PROCEED && r.after);
  const undone = through.filter((r) => (r.after!.status === "reverted" || r.after!.status === "deleted") && r.after!.by !== "agent").length;
  if (undone) parts.push(`You later undid ${undone} of ${through.length} you let through.`);
  return parts.join(" ");
}

const NAME_WIDTH = 16;
const row = (name: string, text: string): string[] => {
  const [first = "", ...rest] = wrapText(text, "", 90 - NAME_WIDTH);
  return [`  ${name.padEnd(NAME_WIDTH - 1)} ${first}`, ...rest.map((l) => " ".repeat(NAME_WIDTH + 2) + l)];
};

/** The screen, from records and red lines alone. */
export function meLines(records: V3Record[], redLines: RedLine[]): string[] {
  const decided = records.filter(isTrainable).length;
  const reasons = records.filter((r) => r.why).length;
  const lines = [`How you decide (from ${plural(decided, "decision")}, ${reasons} with your reasons)`];
  const unsure: string[] = [];
  const always = redLines.map((l) => (l.kind === "path" ? `changes under ${l.glob}` : RED[l.action]));
  for (const k of UI_KINDS) {
    const kind = UI[k as UiKind].kind;
    const mine = records.filter((r) => r.kind === kind);
    const said = sentence(kind, mine);
    if (k === "risk" && always.length) {
      const first = always.join(", ");
      lines.push(...row(UI[k].label, [`${first.charAt(0).toUpperCase()}${first.slice(1)}: always your call (your red lines).`, said].filter(Boolean).join(" ")));
    } else if (said) lines.push(...row(UI[k].label, said));
    else unsure.push(`${UI[k].label} (${mine.filter(isTrainable).length})`);
  }
  if (unsure.length) lines.push(...wrapText(`Not sure yet: ${unsure.join(", ")}. Fewer than ${ME_MIN} examples each.`, "", 90));
  lines.push("", "From your own answers, on this Mac. Nothing on this screen is sent anywhere.");
  return lines;
}

export function meCommand(env: CliEnv): { code: number; lines: string[] } {
  if (!existsSync(env.dbPath)) return { code: 1, lines: ["Nothing here yet. Run `personify init`."] };
  const store = openSnapshotStore(env.dbPath);
  try {
    return { code: 0, lines: meLines(loadRecords(store), store.getSettings("local")?.redLines ?? []) };
  } finally {
    store.close();
  }
}
