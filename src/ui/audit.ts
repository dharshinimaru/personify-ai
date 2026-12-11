/**
 * `personify audit`: everything Personify did in one session, on one screen, and saved as
 * `sessions/<id>.md` in the data folder.
 *
 * Privacy: the task is the first line of your first message, already redacted when it was stored; each
 * step is the same redacted one-liner the log keeps. No code, no other prompt text.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import type { Store } from "../daemon/store.js";
import { AGENT_NAMES } from "../daemon/agents.js";
import { splitGoal, taskIdFor } from "../engine/taskGoal.js";
import { redactSummary } from "../ingest/decisions.js";
import { initAt } from "../v3/autonomy.js";
import { callsOf, summaryDir, summaryFile } from "../v3/log.js";
import type { V3Record } from "../v3/record.js";
import { byTheirRule } from "../v3/review.js";
import { loadSession } from "../v3/session.js";
import { kindStatus } from "../v3/trust.js";
import { actOf, actWords, agreed, isCall, redLineOf } from "./actions.js";
import { kindRows } from "./kinds.js";
import { numbered, whatOf, whyOf } from "./log.js";
import { clip, WIDTH, wrapText } from "./style.js";
import { tallyOf } from "./tally.js";
import { labelOfKind, plural } from "./words.js";

export const MAX_ITEMS = 40;
const TASK_MAX = 120;

export interface SessionInfo {
  id: string;
  agent: string;
  repo?: string;
  start: string;
  end: string;
  calls: V3Record[];
}

/** Every session with something to show, newest first. */
export function sessions(store: Pick<Store, "listV3">): SessionInfo[] {
  const by = new Map<string, V3Record[]>();
  for (const r of store.listV3()) {
    if (!r.sessionId || r.outcome === undefined) continue;
    (by.get(r.sessionId) ?? by.set(r.sessionId, []).get(r.sessionId)!).push(r);
  }
  return [...by]
    .map(([id, all]) => info(id, all))
    .filter((s) => s.calls.length > 0)
    .sort((a, b) => b.end.localeCompare(a.end));
}

function info(id: string, all: V3Record[]): SessionInfo {
  const times = all.map((r) => r.ts).sort();
  const repo = all.find((r) => r.repo)?.repo;
  const agent = AGENT_NAMES[all.find((r) => r.agent)?.agent ?? "claude_code"];
  return { id, agent, ...(repo ? { repo } : {}), start: times[0] ?? "", end: times.at(-1) ?? "", calls: all.filter(isCall) };
}

const pad = (x: number): string => String(x).padStart(2, "0");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const clock = (d: Date): string => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const date = (d: Date, now: Date): string => (d.toDateString() === now.toDateString() ? "" : `${MONTHS[d.getMonth()]} ${d.getDate()} `);

export function lasted(s: Pick<SessionInfo, "start" | "end">): string {
  const min = Math.round((Date.parse(s.end) - Date.parse(s.start)) / 60_000);
  if (min < 1) return "under a minute";
  return min < 90 ? `${min} min` : `${Math.round(min / 6) / 10} hours`;
}

export const span = (s: Pick<SessionInfo, "start" | "end">, now: Date): string => {
  const a = new Date(s.start);
  return `${date(a, now)}${clock(a)}–${clock(new Date(s.end))} (${lasted(s)})`;
};

/** Anything it did, or would have done. */
const items = (calls: V3Record[]): V3Record[] => calls.filter((r) => actOf(r).act !== "let it through" || r.reason === "you said to do it anyway");

/** The same call, run: after a hold or a question, that means you let it. */
function ran(store: Pick<Store, "listEventsBySession">, r: V3Record): boolean {
  return store.listEventsBySession(r.sessionId!).some((e) => {
    if (e.kind !== "post_tool" || e.timestamp < r.ts || !e.tool) return false;
    const command = typeof e.tool.input.command === "string" ? e.tool.input.command : "";
    if (command) return redactSummary(`ran: ${command}`, 140) === r.context;
    const path = String(e.tool.input.file_path ?? "").split("/").pop();
    return !!path && r.context.endsWith(path);
  });
}

/** What you did next, from the same signals `review` uses. */
export function youDid(store: Pick<Store, "listEventsBySession">, r: V3Record): string {
  if (r.reason === "you said to do it anyway") return "you told it to go ahead";
  if (r.verdict) return `you said it was ${r.verdict}`;
  const d = actOf(r);
  if (d.act === "answered for you") return r.choice === "check" ? "you stopped or corrected it" : "not known yet";
  const asks = d.act === "held" || d.act === "asked you";
  if (asks && !d.would && ran(store, r)) return "you approved it";
  if (r.choice !== "proceed" && r.choice !== "check") return "not known yet";
  const did = r.choice === "proceed" ? (asks ? "you approved it" : "you kept it") : "you changed or stopped it";
  const same = byTheirRule(r) ? undefined : agreed(r);
  return same === undefined ? did : `${did} ${same ? "✓ matched" : "✗ differed"}`;
}

/** Red lines and rules that were behind something it did. */
function used(calls: V3Record[]): number {
  const seen = new Set<string>();
  for (const r of calls) {
    const line = redLineOf(r);
    if (line) seen.add(`line:${line}`);
    if (typeof r.features.rule === "string") seen.add(`rule:${r.features.rule}`);
    if ((r.reason ?? "").startsWith("you said ")) seen.add(`said:${r.reason!.replace(" (already reminded)", "")}`);
  }
  return seen.size;
}

function learned(store: Store, calls: V3Record[]): string {
  const by = new Map<V3Record["kind"], number>();
  for (const r of calls) {
    if (r.features.suggested || r.pCheck === undefined || (r.choice === undefined && !r.verdict)) continue;
    by.set(r.kind, (by.get(r.kind) ?? 0) + 1);
  }
  const [top, ...rest] = [...by].sort((a, b) => b[1] - a[1]);
  if (!top) return "nothing yet";
  const have = Math.min(kindStatus(store, top[0]).labelled, 30);
  const more = rest.reduce((n, [, k]) => n + k, 0);
  return `${plural(top[1], "new example")} for ${labelOfKind(top[0])} (${have} of 30)${more ? `, ${more} for other kinds` : ""}`;
}

const GAP = "          ";
const WOULD: Record<string, string> = { held: "would hold", steered: "would steer", "asked you": "would ask", "sent back": "would send back", "answered for you": "would answer" };

export function auditLines(store: Store, s: SessionInfo, o: { now?: Date; dir: string; latest?: boolean }): string[] {
  const now = o.now ?? new Date();
  const acting = kindRows(store, o.dir).some((r) => r.state === "On");
  const lines = wrapText(`Session · ${s.agent}${s.repo ? ` · ${s.repo}` : ""} · ${span(s, now)} · ${acting ? "on" : "learning"}`, "");
  const goal = splitGoal(store.getTask(taskIdFor(s.id))?.goal ?? "").goal.split("\n")[0]!;
  if (goal) lines.push(`Task: "${clip(goal, Math.min(TASK_MAX, WIDTH - 8))}"`);
  const t = tallyOf(s.calls, loadSession(store, s.id).routine);
  lines.push("", `Summary   checked ${plural(t.checked, "step")} · held ${t.held} · steered ${t.steered} · sent back ${t.sent}`);
  if (t.asked || t.answered) lines.push(`${GAP}asked you ${t.asked} · answered for you ${t.answered}`);
  if (!acting || t.wouldSteer || t.wouldSend) lines.push(`${GAP}would have steered ${t.wouldSteer} · you agreed with ${t.wouldSteerAgreed} · would have sent back ${t.wouldSend}`);

  const did = numbered(store, items(s.calls).slice(-MAX_ITEMS));
  const older = items(s.calls).length - did.length;
  lines.push("", "What it did");
  if (!did.length) lines.push("  Nothing: it stepped in nowhere.");
  if (older) lines.push(`  ${plural(older, "earlier item")} not shown: personify log --session ${s.id}`);
  for (const r of did) {
    const d = actOf(r);
    const words = d.would ? WOULD[d.act] ?? d.act : actWords(d);
    const head = `${String(r.n ?? "").padStart(3)}  ${clock(new Date(r.ts))}  ${words.padEnd(15)}  `;
    lines.push(`${head}${clip(whatOf(r), WIDTH - head.length)}`);
    // What you did stays in one piece: beside the reason when it fits, else under it.
    const why = whyOf(r);
    const then = youDid(store, r);
    const under = " ".repeat(12);
    lines.push(...(under.length + why.length + then.length + 3 <= WIDTH ? [`${under}${why} · ${then}`] : [...wrapText(why, under), ...wrapText(then, under)]));
  }

  lines.push("", ...wrapText(`Rules and red lines it used: ${used(s.calls)} · Learned this session: ${learned(store, s.calls)}`, ""));
  lines.push(`Wrong about something? personify review --session${o.latest ? "" : ` ${s.id}`}`);
  if (did.length) lines.push("Full reason: personify why <number>");
  return lines;
}

export const auditFile = (dir: string, sessionId: string): string => summaryFile(dir, sessionId).replace(/\.txt$/, ".md");

/** The same text as the screen, as a file you can open or share. */
export function writeAudit(store: Store, dir: string, s: SessionInfo, now: Date = new Date(), latest = false): string {
  mkdirSync(summaryDir(dir), { recursive: true, mode: 0o700 });
  const file = auditFile(dir, s.id);
  writeFileSync(file, ["# Personify session", "", "```", ...auditLines(store, s, { now, dir, latest }), "```", ""].join("\n"), { mode: 0o600 });
  return file;
}

/** When the agent finishes and when the session ends. Never throws. */
export function saveAudit(store: Store, dir: string, sessionId: string, now: Date = new Date()): void {
  try {
    if (initAt(store) === undefined) return;
    const s = info(sessionId, callsOf(store, sessionId));
    if (s.calls.length) writeAudit(store, dir, s, now);
  } catch {
    // never in the agent's way
  }
}

export const listHeader = "  #  when          agent        repo            how long  checked  actions";

export function listSessionLines(store: Store, all: SessionInfo[], now: Date, max = 15): string[] {
  if (!all.length) return ["No sessions yet. They appear here after your next agent session."];
  const row = all.slice(0, max).map((s, i) => {
    const d = new Date(s.start);
    const t = tallyOf(s.calls, loadSession(store, s.id).routine);
    const did = [t.held && `held ${t.held}`, t.steered && `steered ${t.steered}`, t.sent && `sent back ${t.sent}`, t.asked && `asked ${t.asked}`, t.answered && `answered ${t.answered}`].filter(Boolean).join(", ");
    const when = `${date(d, now)}${clock(d)}`;
    const line = `${String(i + 1).padStart(3)}  ${when.padEnd(12)}  ${s.agent.padEnd(11)}  ${clip(s.repo ?? "-", 14).padEnd(14)}  ${lasted(s).replace("under a minute", "<1 min").padEnd(8)}  ${String(t.checked).padStart(7)}  ${did || "-"}`;
    return line.length <= WIDTH ? line : `${line.slice(0, WIDTH - 1)}…`;
  });
  return [listHeader, ...row, "", "One session in full: personify audit <number>"];
}
