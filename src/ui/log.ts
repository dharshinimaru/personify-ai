/**
 * `personify log` and `personify why <number>`: one entry per call, saying what the agent was doing,
 * what Personify did (or would have done), why, how sure, and how to say it was wrong.
 */
import type { Store } from "../daemon/store.js";
import { redactSummary } from "../ingest/decisions.js";
import { AGENT_NAMES } from "../daemon/agents.js";
import { isTrainable, loadRecords, type V3Record } from "../v3/record.js";
import type { DecisionKind } from "../v3/taxonomy.js";
import { actOf, actWords, agreed, isCall, redLineOf } from "./actions.js";
import { clip, WIDTH, wrapText } from "./style.js";
import { HABIT_YOU, LEARNING_LINE, labelOfKind, plural } from "./words.js";

const SEQ_KEY = "ui:seq";

/** Gives every listed call a number that stays its own. */
export function numbered(store: Pick<Store, "getKv" | "setKv" | "upsertV3">, records: V3Record[]): V3Record[] {
  let seq = Number(store.getKv(SEQ_KEY) ?? 0) || 0;
  const before = seq;
  const out = records.map((r) => {
    if (r.n !== undefined) return r;
    const next = { ...r, n: ++seq };
    store.upsertV3(next);
    return next;
  });
  if (seq !== before) store.setKv(SEQ_KEY, String(seq));
  return out;
}

export const findNumbered = (store: Pick<Store, "listV3">, n: number): V3Record | undefined => store.listV3().find((r) => r.n === n);

/** What the agent was doing. */
export function whatOf(r: V3Record): string {
  // Up-front questions are about a whole task; its words are never stored, only which kinds were open.
  if (r.context.startsWith("predicted: ")) return "a new task";
  if (r.context === "stopped the agent from finishing" || (r.event === "stop" && r.outcome === "pre_review")) return '"done"';
  return r.context
    .replace(/^ran: /, "")
    .replace(/^edited: /, "edit ")
    .replace(/^wrote: /, "write ")
    .replace(/^deleted: /, "delete ")
    .replace(/^asked judge: /, "asked first: ");
}

const FEATURE_WORDS: Record<string, string> = {
  "scope creep": "changed more than you asked",
  "rename not asked for": "an extra rename you didn't ask for",
  "no end-to-end run": "never ran it end to end",
  "uncommitted changes": "left changes uncommitted",
  "TODO left": "left TODOs",
  "new dependency": "added a dependency",
  "docs not updated": "docs not updated",
  "pattern mismatch": "files in unusual folders",
  size: "much bigger than usual",
};

const featuresIn = (reason: string): string[] => Object.entries(FEATURE_WORDS).flatMap(([k, v]) => (reason.includes(k) ? [v] : []));

/** How many past calls of yours the guess rested on. */
export const evidenceOf = (r: V3Record): number => Math.round(Number(r.features.level === "exact" ? r.features.n : r.features.kind_n) || 0);

const sureness = (r: V3Record, long: boolean): string => {
  if (r.confidence === undefined) return "";
  const n = evidenceOf(r);
  const pct = `${Math.round(r.confidence * 100)}%`;
  if (long) return ` (${pct} sure${n ? `, from ${plural(n, "past call")}` : ""})`;
  return ` (${pct}${n ? `, ${plural(n, "call")}` : ""})`;
};

/** Why, in a few words. */
export function whyOf(r: V3Record, long = false): string {
  const reason = r.reason ?? "";
  const line = redLineOf(r);
  if (line) return line === "your red lines" ? "one of your red lines" : `red line: ${line}`;
  if (reason === "you said to do it anyway") return reason;
  if (reason.startsWith("you said ")) return reason.replace(" (already reminded)", "");
  if (r.id.endsWith(":answered")) return "you've approved prompts like this";
  if (r.id.endsWith(":sentback")) return "it failed your done check";
  if (reason.startsWith("blocked:")) return "it goes against one of your rules";
  if (r.outcome === "pre_review") {
    const found = featuresIn(reason);
    return `${found.join(", ") || "work like this usually comes back"}${sureness(r, long)}`;
  }
  const open = /^up-front questions: (.+?)(?: \(shadow\))?$/.exec(reason);
  if (open) return `open questions on ${open[1]!.split(", ").map((k) => labelOfKind(k as DecisionKind).toLowerCase()).join(", ")}`;
  const act = actOf(r).act;
  if (act === "steered") return `you usually ${HABIT_YOU[r.kind]}${sureness(r, long)}`;
  if (act === "asked you") return r.unsure === false ? `you usually ${HABIT_YOU[r.kind]}${sureness(r, long)}` : `not sure what you'd want (${labelOfKind(r.kind).toLowerCase()})`;
  return r.unsure ? "not sure either way" : `likely fine${sureness(r, long)}`;
}

/** What you then did, once your next message or a review says. */
function outcomeOf(r: V3Record): string {
  if (r.verdict) return ` · you said: it was ${r.verdict}${r.alt ? ` (${r.alt})` : ""}`;
  const same = agreed(r);
  if (same === undefined) return "";
  return ` · you did: ${r.choice === "proceed" ? "kept it" : "changed or stopped it"} · ${same ? "✓ matched" : "✗ differed"}`;
}

const pad = (x: number): string => String(x).padStart(2, "0");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function timeOf(ts: string, now: Date): string {
  const d = new Date(ts);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === now.toDateString() ? time : `${MONTHS[d.getMonth()]} ${d.getDate()} ${time}`;
}

export const whereOf = (r: V3Record): string => `${AGENT_NAMES[r.agent ?? "claude_code"]}${r.repo ? ` · ${r.repo}` : ""}`;

const INDENT = "     ";

export function entryLines(r: V3Record, now: Date): string[] {
  const d = actOf(r);
  const head = `${String(r.n ?? "").padStart(3)}  ${timeOf(r.ts, now)}  ${clip(whereOf(r), 24).padEnd(24)}  ${actWords(d)}`;
  const room = WIDTH - head.length - 2;
  const what = whatOf(r);
  const first = what.length <= room ? [`${head}  ${what}`] : [head, `${INDENT}${clip(what, WIDTH - INDENT.length)}`];
  // What you did stays in one piece: on the same line when it fits, else on its own.
  const why = whyOf(r);
  const then = outcomeOf(r).replace(/^ · /, "");
  const joined = then ? `${why} · ${then}` : why;
  const lines = [...first, ...(INDENT.length + joined.length <= WIDTH ? [`${INDENT}${joined}`] : [...wrapText(why, INDENT), ...wrapText(then, INDENT)])];
  // Something of theirs doing the stopping is changed with the rule, not taught.
  if (!d.would && d.act !== "let it through" && d.act !== "held" && r.n !== undefined && !r.verdict) lines.push(`${INDENT}→ wrong? personify review ${r.n}`);
  return lines;
}

/** Worth an entry of its own: anything it did or would have done, and anything it was unsure of. */
const noteworthy = (r: V3Record): boolean => actOf(r).act !== "let it through" || r.worth === true || r.reason === "you said to do it anyway";

export const MAX_ENTRIES = 12;

export function listLines(store: Pick<Store, "getKv" | "setKv" | "upsertV3">, calls: V3Record[], opts: { now?: Date; all?: boolean } = {}): string[] {
  const now = opts.now ?? new Date();
  const real = calls.filter(isCall);
  const interesting = real.filter(noteworthy);
  const shown = numbered(store, opts.all ? interesting : interesting.slice(-MAX_ENTRIES));
  const lines = shown.flatMap((r) => entryLines(r, now));
  const older = interesting.length - shown.length;
  const quiet = real.length - interesting.length;
  const rest = [...(older ? [`${plural(older, "earlier entry", "earlier entries")} not shown (personify log --all)`] : []), ...(quiet ? [`${plural(quiet, "other call")} let through`] : [])];
  if (rest.length) lines.push("", ...rest.map((x) => `  ${x}`));
  if (shown.some((r) => actOf(r).would)) lines.push("", ...wrapText(`"would have" means it is still Learning. ${LEARNING_LINE}`, "  "));
  if (shown.length) lines.push("", "Why: personify why <number>    Say if it was right: personify review");
  return lines;
}

/** Past calls of the same kind that point the same way, newest first. */
function learnedFrom(store: Pick<Store, "listV3" | "listDecisions" | "listWork" | "listLabels">, r: V3Record, k = 3): V3Record[] {
  const side = (r.pCheck ?? 0) >= 0.5 ? "check" : "proceed";
  const pool = loadRecords(store).filter((x) => x.id !== r.id && x.kind === r.kind && isTrainable(x) && x.choice === side && x.ts <= r.ts && x.context);
  const near = pool.filter((x) => x.repo === r.repo);
  return (near.length ? near : pool).slice(-k).reverse();
}

export function whyLines(store: Pick<Store, "listV3" | "listDecisions" | "listWork" | "listLabels">, r: V3Record, now: Date = new Date()): string[] {
  const d = actOf(r);
  const line = redLineOf(r);
  const field = (name: string, value: string): string[] => wrapText(value, "           ").map((l, i) => (i ? l : `  ${name.padEnd(9)}${l.slice(11)}`));
  const lines = [`#${r.n} · ${whereOf(r)} · ${timeOf(r.ts, now)} · ${actWords(d)}`, "", ...field("What", whatOf(r))];
  if (line || (r.reason ?? "").startsWith("you said ") || (r.reason ?? "").startsWith("blocked:")) {
    lines.push(...field("Why", whyOf(r)));
    if (line) lines.push("", "  Red lines always wait for you. Change them: personify redlines");
    else lines.push("", "  That was your own instruction, not a guess.");
    return lines;
  }
  if (r.id.endsWith(":sentback")) {
    lines.push(...field("Why", "your done rules sent it back"));
    lines.push("", "  See your rules: personify rules");
    return lines;
  }
  lines.push(...field("Why", whyOf(r, true)));
  const then = outcomeOf(r).replace(/^ · (?:you did: |you said: )?/, "");
  if (then) lines.push(...field(r.verdict ? "You said" : "You did", then));
  const past = learnedFrom(store, r);
  if (past.length) {
    lines.push("", "  Learned from calls like these:");
    for (const p of past) lines.push(`    ${clip(`· ${timeOf(p.ts, now)} · ${redactSummary(whatOf(p), 60)} → ${p.choice === "proceed" ? "you kept it" : "you changed or stopped it"}`, WIDTH - 4)}`);
  }
  lines.push("", `  Wrong, or right? Teach it: personify review ${r.n}`);
  return lines;
}
