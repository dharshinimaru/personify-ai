/**
 * `personify`: the home screen, and `personify status` (the same with every kind). Today's calls, how
 * far along each kind is, and at most one warning with the command that fixes it. Read-only.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ago } from "./ago.js";
import { HEARD, lastSeen } from "./visible.js";
import { realDaemon, type DaemonControl } from "../cli/daemonControl.js";
import type { CliEnv } from "../cli/env.js";
import { AGENT_LABEL, hooksInstalled } from "../cli/hooksState.js";
import { MAX_ECE, modeOf, NEVER_AUTO, PROMOTION, promotionStatus, readRecords } from "../daemon/autoAnswer.js";
import { openSnapshotStore, type Store } from "../daemon/store.js";
import { rework } from "../engine/behaviour/workLive.js";
import { probeLocalLlm, type LocalStatus } from "../engine/localLlm.js";
import { DECISION_TYPES } from "../cli/init.js";
import type { AgentName } from "../shared/schema.js";
import { experimentResult, headline, NEEDED } from "../v3/experiment.js";
import { autoOnEnabled, DAY3, initAt, isCapped } from "../v3/autonomy.js";
import { excluded, recentNews, stuckLine } from "./autoOn.js";
import { actOf, agreed, callsSince, redLineOf, startOfDay, toCheck, type Act } from "./actions.js";
import { byProgress, kindRows, stateWords, type Row } from "./kinds.js";
import { pausedNote } from "./paused.js";
import { clip, PLAIN, WIDTH, wrapText, type Style } from "./style.js";
import { LEARNING_LINE, plural, UI } from "./words.js";

export interface HomeDeps {
  daemon?: DaemonControl;
  /** Is the local model answering? */
  probe?: () => Promise<LocalStatus>;
  now?: () => Date;
  style?: Style;
  /** Every kind, not just the six furthest along. */
  all?: boolean;
}

export const TOP = 6;
/** The agents that were connected when you set up, so one going missing is said. */
export const CONNECTED_KEY = "ui:connected";

export function connectedAgents(env: CliEnv): AgentName[] {
  const hooks = hooksInstalled(env);
  return (Object.keys(hooks) as AgentName[]).filter((a) => hooks[a]);
}

const header = (left: string, right: string, s: Style): string => {
  const gap = WIDTH - left.length - right.length;
  return gap >= 2 ? `${s.bold(left)}${" ".repeat(gap)}${right}` : `${s.bold(left)}\n${right}`;
};

const connectedWords = (agents: AgentName[]): string => (agents.length ? `${agents.map((a) => AGENT_LABEL[a]).join(" · ")} connected` : "No agent connected");

interface Warning {
  text: string;
  fix: string;
}

/** The one thing most worth fixing. */
async function warningFor(env: CliEnv, store: Store, rows: Row[], agents: AgentName[], deps: HomeDeps): Promise<Warning | undefined> {
  if (!agents.length) return { text: "No agent is connected, so it isn't learning", fix: "personify init" };
  if (!(await (deps.daemon ?? realDaemon).isUp(env))) return { text: "The background service is not running", fix: "personify init" };
  const paused = rows.find((r) => r.state === "Paused");
  if (paused) {
    const why = pausedNote(store, paused.ui)?.why ?? "it stopped matching what you do";
    return { text: `${paused.label} paused, back to asking you: ${why}`, fix: "personify review" };
  }
  // A permission kind that is on but whose sureness no longer holds.
  const records = readRecords(env.personifyDir);
  for (const type of DECISION_TYPES) {
    if (NEVER_AUTO.has(type) || modeOf(store, type) !== "auto" || isCapped(store, "claude_code", type)) continue;
    const st = promotionStatus(records, type);
    if (st.ece !== null && st.labelled >= PROMOTION.minLabelled && st.ece >= MAX_ECE) return { text: "Permission prompts: it has been less right than it sounds", fix: "personify off prompts" };
  }
  let was: AgentName[] = [];
  try {
    was = JSON.parse(store.getKv(CONNECTED_KEY) ?? "[]") as AgentName[];
  } catch {
    was = [];
  }
  const gone = was.find((a) => !agents.includes(a));
  if (gone) return { text: `${AGENT_LABEL[gone]} is no longer connected`, fix: "personify init" };
  const quiet = silence(env, store, agents, deps.now?.() ?? new Date());
  if (quiet) return quiet;
  const model = await (deps.probe ?? (() => probeLocalLlm({ dir: env.personifyDir })))().catch(() => undefined);
  if (model && model.kind !== "ready") return { text: "The local model isn't answering, so no new rules are written", fix: "personify dev model" };
  return undefined;
}

const DAY_MS = 86_400_000;
/** A session file this much newer than the last call means calls aren't arriving. */
const BEHIND_MS = 10 * 60_000;

/** When Claude Code last wrote any session, from file times alone: nothing is read. */
function newestSession(env: CliEnv): number {
  let newest = 0;
  try {
    for (const project of readdirSync(env.claudeProjectsDir)) {
      try {
        const dir = join(env.claudeProjectsDir, project);
        for (const f of readdirSync(dir)) if (f.endsWith(".jsonl")) newest = Math.max(newest, statSync(join(dir, f)).mtimeMs);
      } catch {
        /* not a folder, or gone */
      }
    }
  } catch {
    return 0;
  }
  return newest;
}

/** Set up, but nothing is arriving. */
function silence(env: CliEnv, store: Store, agents: AgentName[], now: Date): Warning | undefined {
  const t0 = initAt(store);
  if (t0 === undefined) return undefined;
  const heard = Math.max(t0, Date.parse(lastSeen(store)?.at ?? "") || 0, Date.parse(store.getKv(HEARD) ?? "") || 0);
  if (agents.includes("claude_code") && newestSession(env) > heard + BEHIND_MS) return { text: "Claude Code is working but its calls don't arrive", fix: "personify doctor" };
  if (now.getTime() - heard > DAY_MS) return { text: "Nothing seen in over a day", fix: "personify doctor" };
  return undefined;
}

/** "Last active 2 min ago · Claude Code · LifeQuest" */
function activeLine(store: Store, now: Date): string | undefined {
  const seen = lastSeen(store);
  if (seen) return clip(`Last active ${ago(seen.at, now)} · ${AGENT_LABEL[seen.agent]}${seen.repo ? ` · ${seen.repo}` : ""}`, WIDTH);
  return initAt(store) === undefined ? undefined : "No call seen yet. Start an agent session, then look again.";
}

const warningLines = (w: Warning, s: Style): string[] => {
  const fix = `Fix: ${w.fix}`;
  return [s.yellow(`! ${clip(w.text, WIDTH - fix.length - 5)} · ${fix}`)];
};

/** "  Held 2 of your red lines (force push)      personify log" */
const row = (left: string, right: string): string => (right ? `${`  ${clip(left, WIDTH - right.length - 4)}`.padEnd(WIDTH - right.length - 2)}  ${right}`.trimEnd() : `  ${clip(left, WIDTH - 2)}`);

const times = (n: number): string => plural(n, "time");

function todayLines(store: Store, now: Date): string[] {
  const today = callsSince(store, startOfDay(now));
  const waiting = toCheck(store, now).length;
  const count = new Map<string, number>();
  const redLines = new Set<string>();
  let wouldSteer = 0;
  let wouldAgreed = 0;
  let wouldLabelled = 0;
  for (const r of today) {
    const d = actOf(r);
    const key = `${d.would ? "would " : ""}${d.act}`;
    count.set(key, (count.get(key) ?? 0) + 1);
    if (d.act === "held") redLines.add(redLineOf(r) ?? "your red lines");
    if (d.would && d.act === "steered") {
      wouldSteer++;
      const a = agreed(r);
      if (a !== undefined) wouldLabelled++;
      if (a) wouldAgreed++;
    }
  }
  const n = (a: Act, would = false): number => count.get(`${would ? "would " : ""}${a}`) ?? 0;
  const said: string[] = [];
  const named = [...redLines].filter((x) => x !== "your red lines").join(", ");
  if (n("held")) {
    // Names only as far as they fit beside the command on the right.
    const names = [...redLines].filter((x) => x !== "your red lines");
    const full = `Held ${n("held")} of your red lines${names.length ? ` (${named})` : ""}`;
    said.push(full.length <= 44 || names.length < 2 ? full : `Held ${n("held")} of your red lines (${names[0]} +${names.length - 1})`);
  }
  if (n("sent back")) said.push(`Sent work back ${times(n("sent back"))}`);
  if (n("steered")) said.push(`Steered ${times(n("steered"))}`);
  if (n("asked you")) said.push(`Asked you ${times(n("asked you"))}`);
  if (n("answered for you")) said.push(`Answered ${plural(n("answered for you"), "permission prompt")} for you`);
  if (wouldSteer) said.push(`Would have steered ${times(wouldSteer)}${wouldLabelled ? `; you agreed with ${wouldAgreed} of them` : ""}`);
  if (n("sent back", true)) said.push(`Would have sent work back ${times(n("sent back", true))}`);
  if (n("asked you", true)) said.push(`Would have asked you ${times(n("asked you", true))}`);
  const lines = said.slice(0, 4);
  if (!lines.length) lines.push(today.length ? `${plural(today.length, "call")}, all let through` : "Nothing yet today.");
  const links = today.length ? ["personify log", ...(waiting ? [`personify review  (${waiting} to check)`] : [])] : waiting ? [`personify review  (${waiting} to check)`] : [];
  while (lines.length < links.length) lines.push("");
  const width = Math.max(0, ...links.map((l) => l.length));
  return ["Today", ...lines.map((l, i) => row(l, links[i]?.padEnd(width) ?? ""))];
}

const bar = (x: number): string => {
  const full = Math.min(10, Math.max(0, Math.floor(x * 10 + 1e-9)));
  return "█".repeat(full) + "░".repeat(10 - full);
};

/** The shortest name `personify on` takes for a kind. */
const shortName = (ui: Row["ui"]): string => [...UI[ui].names].sort((a, b) => a.length - b.length)[0]!;

export function kindLines(rows: Row[], s: Style): string[] {
  return rows.flatMap((r) => {
    const base = `  ${r.label.padEnd(18)}  ${bar(r.progress)}  `;
    const said = r.detail === "always your call" ? "Always your call" : `${stateWords(r)}: ${r.detail}`;
    const hint = r.state === "Ready" ? `turn on: personify on ${r.ui === "dependencies" ? "deps" : UI[r.ui].names[0]}` : "";
    const paint = r.state === "Ready" || r.state === "On" ? s.green : r.state === "Paused" ? s.yellow : (x: string) => x;
    const line = `${base}${paint(said)}`;
    if (!hint) return [line];
    const used = base.length + said.length;
    if (used + 2 + hint.length <= WIDTH) return [`${line}  ${hint}`];
    const short = `→ personify on ${shortName(r.ui)}`;
    if (used + 2 + short.length <= WIDTH) return [`${line}  ${short}`];
    return [line, `${" ".repeat(base.length)}${hint}`];
  });
}

function weekLine(store: Store, now: Date): string | undefined {
  const r = rework(store.listWork(), now.getTime());
  if (!r.week.turns) return undefined;
  const pct = (x: { back: number; turns: number }): string => `${Math.round((x.back / x.turns) * 100)}%`;
  return `Your agents' work this week: ${pct(r.week)} needed changes${r.before.turns ? ` (was ${pct(r.before)})` : ""}`;
}

function testLines(store: Store): string[] {
  const e = experimentResult(store);
  if (!e.state?.running) return [];
  if (e.verdict !== "not_enough") return [clip(headline(e), WIDTH)];
  const k = Math.min(e.have.on, e.have.off);
  return [`Test running: with Personify vs without, ${k} of ${NEEDED.sessions} sessions each.`];
}

const MAX_STUCK = 2;

/** From day 3: why a kind with enough examples still isn't helping. */
function stuckLines(store: Store, rows: Row[], now: Date): string[] {
  const t0 = initAt(store);
  if (!autoOnEnabled(store) || t0 === undefined || now.getTime() - t0 < DAY3.startMs) return [];
  const all = rows.filter((r) => !excluded(store, r.ui)).flatMap((r) => stuckLine(r) ?? []);
  return [...all.slice(0, MAX_STUCK).map((l) => `  ${clip(l, WIDTH - 2)}`), ...(all.length > MAX_STUCK ? [`  … and ${all.length - MAX_STUCK} more like that`] : [])];
}

export async function homeLines(env: CliEnv, deps: HomeDeps = {}): Promise<string[]> {
  const s = deps.style ?? PLAIN;
  const now = deps.now?.() ?? new Date();
  const agents = connectedAgents(env);
  if (!existsSync(env.dbPath)) {
    return [header("Personify · Not set up yet", connectedWords(agents), s), "", "It learns how you make the small calls when coding. Start with: personify init"];
  }
  const store = openSnapshotStore(env.dbPath);
  try {
    const rows = kindRows(store, env.personifyDir);
    const on = rows.filter((r) => r.state === "On" && !r.suggests).length;
    const suggesting = rows.filter((r) => r.suggests).length;
    const title = on ? `Personify · Acting for you on ${plural(on, "kind")}` : suggesting ? `Personify · Suggesting on ${plural(suggesting, "kind")}` : "Personify · Learning your judgment";
    const active = activeLine(store, now);
    const lines = [...(active ? [s.dim(active)] : []), header(title, connectedWords(agents), s)];
    const warning = await warningFor(env, store, rows, agents, deps);
    if (warning) lines.push(...warningLines(warning, s));
    for (const n of recentNews(store, now).slice(0, 3)) lines.push(...wrapText(`New: ${n}`, "").map((l) => s.green(l)));
    lines.push("", ...todayLines(store, now), "");
    lines.push(autoOnEnabled(store) ? "How far along it is (each kind turns on by itself once it's proven)" : "How far along it is (it only acts once it's proven, one kind at a time)");
    const sorted = byProgress(rows);
    lines.push(...kindLines(deps.all ? sorted : sorted.slice(0, TOP), s));
    if (!deps.all) lines.push("  … `personify status` shows all of them");
    lines.push(...stuckLines(store, rows, now));
    if (rows.some((r) => r.state === "Learning")) lines.push(...LEARNING_LINE.split(/(?<=\.) /).map((x, i) => s.dim(`  ${i ? "          " : "Learning: "}${x}`)));
    const week = weekLine(store, now);
    const test = testLines(store);
    if (week || test.length) lines.push("", ...(week ? [week] : []), ...test);
    if (deps.all) lines.push("", "More numbers: personify status --details");
    return lines;
  } finally {
    store.close();
  }
}
