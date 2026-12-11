/**
 * Builds what the next send would carry, from records already on this machine. Fields are picked one by
 * one (nothing is copied wholesale) and each item is checked against the schema; one that doesn't fit is
 * left out. `serialize` is the only way a payload becomes bytes.
 */
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname, release, userInfo } from "node:os";
import { basename } from "node:path";
import type { CliEnv } from "../cli/env.js";
import { hooksInstalled } from "../cli/hooksState.js";
import { AGENTS } from "../daemon/agents.js";
import { isUserDecision, readRecords, wouldAnswer, type PermissionRecord } from "../daemon/autoAnswer.js";
import { readPausedRepos } from "../daemon/optOut.js";
import type { Store } from "../daemon/store.js";
import type { WorkRecord } from "../engine/behaviour/workTypes.js";
import { resolveLocalLlmConfig, userName } from "../engine/localLlm.js";
import type { AgentName } from "../shared/schema.js";
import { actOf, isCall, type Act } from "../ui/actions.js";
import { kindRows } from "../ui/kinds.js";
import { UI } from "../ui/words.js";
import { initAt } from "../v3/autonomy.js";
import { loadExperiment } from "../v3/experiment.js";
import { percentile } from "../v3/latency.js";
import type { V3Record } from "../v3/record.js";
import { loadSession } from "../v3/session.js";
import { kindOf } from "../v3/taxonomy.js";
import { readErrors } from "./errors.js";
import {
  CONSENT_VERSION,
  ERROR_CODES,
  EVENTS,
  KINDS,
  MAX_DAYS,
  MAX_EXAMPLES,
  MAX_PAYLOAD_BYTES,
  MODEL,
  OPTIONS,
  SCHEMA_VERSION,
  TOOLS,
  validateDay,
  validateExample,
  validatePayload,
  VERSION,
  type Counts,
  type Day,
  type Example,
  type Features,
  type Install,
  type KindDay,
  type Payload,
} from "./schema.js";
import { commandShape } from "./shape.js";
import { scrub } from "./scrub.js";
import { textOn, type ShareState } from "./state.js";

/** How far back a send looks: late answers update a day already sent, and older things are given up on. */
export const WINDOW_DAYS = 7;
const DAY_MS = 86_400_000;

export interface BuildInput {
  store: Store;
  env: CliEnv;
  state: Pick<ShareState, "installId" | "salt" | "enabledAt" | "sent"> & Partial<Pick<ShareState, "consent" | "consentVersion" | "text" | "textVersion" | "textEnabledAt">>;
  now: Date;
}

export interface Built {
  /** One or more batches, each within the size limit. */
  batches: Payload[];
  /** What to remember as queued. */
  sent: Record<string, string>;
}

export function personifyVersion(): string {
  try {
    const v = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: string }).version ?? "";
    return VERSION.test(v) ? v : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function installBlock({ store, env, state, now }: BuildInput): Install {
  const hooks = hooksInstalled(env);
  const model = resolveLocalLlmConfig({ dir: env.personifyDir }).model.toLowerCase();
  const since = initAt(store) ?? Date.parse(state.enabledAt!);
  const os = process.platform;
  return {
    id: state.installId!,
    version: personifyVersion(),
    os: os === "darwin" || os === "linux" || os === "win32" ? os : "other",
    osMajor: Number.parseInt(release(), 10) || 0,
    nodeMajor: Number.parseInt(process.versions.node, 10) || 0,
    agents: AGENTS.filter((a) => hooks[a]),
    model: MODEL.test(model) ? model : "other",
    daysSinceInstall: Math.max(0, Math.floor((now.getTime() - since) / DAY_MS)),
    consentVersion: CONSENT_VERSION,
  };
}

const countBucket = (n: number) => (n <= 0 ? "0" : n === 1 ? "1" : n <= 3 ? "2-3" : n <= 9 ? "4-9" : "10+");
const lineBucket = (n: number) => (n <= 0 ? "0" : n <= 10 ? "1-10" : n <= 50 ? "11-50" : n <= 200 ? "51-200" : n <= 1000 ? "201-1000" : "1000+");
/** Records keep characters, not lines. */
const lines = (chars: number) => lineBucket(Math.ceil(chars / 40));
const round = (x: number, places = 3): number => Math.round(x * 10 ** places) / 10 ** places;
const unit = (x: number): number => round(Math.min(1, Math.max(0, x)));

const toolName = (name: string): (typeof TOOLS)[number] =>
  name.startsWith("mcp__") || name.startsWith("MCP:") ? "mcp" : (TOOLS.find((t) => t.toLowerCase() === name.toLowerCase()) ?? "other");

/** The tool and shape behind a record's one-line summary. Only the verb in front is believed. */
function actionOfRecord(r: V3Record): Pick<Example, "tool" | "shape"> {
  if (r.features.prereview || r.event === "stop") return { tool: "Stop", shape: null };
  const m = /^(ran|wrote|edited|deleted): (.*)$/s.exec(r.context);
  if (m) return m[1] === "ran" ? { tool: "Bash", shape: commandShape(m[2]!) } : { tool: m[1] === "wrote" ? "Write" : "Edit", shape: null };
  if (r.context.startsWith("asked judge")) return { tool: "other", shape: null };
  return { tool: /^[\w:]+$/.test(r.context) ? toolName(r.context) : "none", shape: null };
}

function featuresOfRecord(r: V3Record): Features {
  const f = r.features;
  const n = (k: string): number => (typeof f[k] === "number" ? (f[k] as number) : 0);
  if (f.prereview)
    return {
      files: countBucket(n("files")),
      folders: countBucket(n("folders")),
      newFiles: countBucket(n("newFolders")),
      lines: lines(n("chars")),
      newDependency: n("newDep") === 1,
      ranAfterEdit: n("noRun") === 0,
      uncommitted: n("uncommitted") === 1,
      todoLeft: n("todo") === 1,
      docsMissing: n("docsMissing") === 1,
      rename: n("rename") === 1,
    };
  return typeof f.kind_n === "number" ? { pastCases: countBucket(f.kind_n) } : {};
}

interface Candidate {
  key: string;
  ts: string;
  repo: string | undefined;
  example: Omit<Example, "id" | "date" | "repo">;
}

const stepBucket = (n: number) => (n <= 0 ? "0" : n <= 5 ? "1-5" : n <= 20 ? "6-20" : n <= 50 ? "21-50" : "51+");
const minuteBucket = (n: number) => (n <= 0 ? "0" : n <= 5 ? "1-5" : n <= 30 ? "6-30" : n <= 120 ? "31-120" : "121+");

/** The decision record's structured fields, picked one by one into closed values. No text, names or paths. */
function personaOfRecord(r: V3Record): Partial<Example> {
  const s = r.situation;
  const c = r.choices;
  const st = r.strength;
  const a = r.after;
  // The agent's own wording of an approach is its words: only whether they took it is sent.
  const option = (v: string): NonNullable<Example["choices"]>["agent"] => OPTIONS.find((o) => o === v) ?? (v === c?.agent ? "own" : "other");
  const strength: NonNullable<Example["strength"]> = { ...(st?.pace ? { pace: st.pace } : {}), ...(st?.words ? { words: st.words } : {}), ...(st?.repeats ? { repeats: countBucket(st.repeats) } : {}) };
  return {
    ...(s
      ? {
          situation: {
            taskType: s.taskType,
            language: s.language,
            framework: s.framework,
            stage: s.stage,
            step: stepBucket(s.step),
            minutes: minuteBucket(s.minutes),
            filesChanged: countBucket(s.filesChanged),
            testsRun: s.testsRun,
            ...(s.testsExist === undefined ? {} : { testsExist: s.testsExist }),
            pendingFiles: countBucket(s.pendingFiles),
            pendingLines: lineBucket(s.pendingLines),
            away: s.away,
            deadline: s.deadline,
          },
        }
      : {}),
    ...(c ? { choices: { family: c.family, agent: option(c.agent), person: c.person === undefined ? null : option(c.person) } } : {}),
    ...(Object.keys(strength).length ? { strength } : {}),
    ...(r.condition?.features.length ? { conditions: [...r.condition.features] } : {}),
    ...(a ? { later: { status: a.status, ...(a.by ? { by: a.by } : {}), lines: lineBucket(a.lines), kept: lineBucket(a.kept), userCommits: countBucket(a.userCommits), agentCommits: countBucket(a.agentCommits) } } : {}),
    ...(r.overridden ? { overridden: true } : {}),
  };
}

/** Their explanation and any condition no feature covers, scrubbed. Only what they said after the second yes. */
function wordsOf(r: V3Record, since: string, names: string[]): Example["words"] {
  const reason = r.why && r.whyAt && r.whyAt >= since ? scrub(r.why, { names }) : undefined;
  const cond = r.condition?.text && !r.condition.features.length && r.condition.at >= since ? scrub(r.condition.text, { names }) : undefined;
  return reason || cond ? { ...(reason ? { reason } : {}), ...(cond ? { condition: cond } : {}) } : undefined;
}

/** Words that are theirs whatever their case: taken out of anything they wrote. */
function ownNames({ store, env }: BuildInput): string[] {
  const roots = store.getSettings("local")?.includedRepos ?? [];
  const me = userName({ dir: env.personifyDir });
  let account = "";
  try {
    account = userInfo().username;
  } catch {
    /* none */
  }
  return [...roots.map((r) => basename(r)), ...store.decisionRepos(), ...store.listV3().flatMap((r) => r.repo ?? []), account, hostname().split(".")[0]!, basename(env.home), me === "the user" ? "" : me].filter(Boolean);
}

function fromCall(r: V3Record, text?: { since: string; names: string[] }): Candidate | undefined {
  const guessed = r.pCheck !== undefined;
  const chosen = r.choice === "proceed" || r.choice === "check";
  const said = r.why !== undefined || r.condition !== undefined;
  if (!r.agent || !(r.situation ? chosen || said || r.after !== undefined || r.overridden : chosen && guessed)) return undefined;
  const { tool, shape } = actionOfRecord(r);
  const words = text ? wordsOf(r, text.since, text.names) : undefined;
  return {
    key: `call:${r.id}`,
    ts: r.ts,
    repo: r.repo,
    example: {
      source: "call",
      kind: r.kind,
      agent: r.agent,
      tool,
      shape,
      features: featuresOfRecord(r),
      guess: guessed ? (r.pCheck! >= 0.5 ? "check" : "proceed") : null,
      confidence: guessed ? unit(Math.max(r.pCheck!, 1 - r.pCheck!)) : null,
      outcome: chosen ? (r.choice === "check" ? "changed" : "kept") : r.overridden ? "approved" : r.condition ? "depends" : "unanswered",
      review: r.verdict ?? null,
      ...personaOfRecord(r),
      ...(words ? { words } : {}),
    },
  };
}

const permissionKind = (r: PermissionRecord) => kindOf(r.type) ?? "ask_or_proceed";

function fromPermission(r: PermissionRecord): Candidate {
  const tool = toolName(r.tool);
  const what = tool === "Bash" || tool === "Shell" ? r.what?.replace(/^(Bash|Shell): /, "") : undefined;
  return {
    key: `permission:${r.agent ?? "claude_code"}:${r.ts}:${r.type}:${r.tool}:${r.what ?? ""}`,
    ts: r.ts,
    repo: r.repo,
    example: {
      source: "permission",
      kind: permissionKind(r),
      agent: r.agent ?? "claude_code",
      tool,
      shape: what && what !== r.tool ? commandShape(what) : null,
      features: {},
      guess: r.p >= 0.5 ? "proceed" : "check",
      confidence: unit(Math.max(r.p, 1 - r.p)),
      outcome: r.outcome === "accepted" ? "approved" : r.outcome === "undone" ? "reverted" : "rejected",
      review: null,
    },
  };
}

function fromTurn(w: WorkRecord): Candidate | undefined {
  if (!w.label) return undefined;
  const p = typeof w.p === "number" ? w.p : undefined;
  return {
    key: `turn:${w.id}`,
    ts: w.ts,
    repo: w.repo,
    example: {
      source: "turn",
      kind: w.files.length >= 4 || w.created >= 2 ? "scope" : "approach",
      agent: "claude_code",
      tool: "none",
      shape: null,
      features: { files: countBucket(w.files.length), newFiles: countBucket(w.created), lines: lines(w.added + w.removed) },
      guess: p === undefined ? null : p >= (w.threshold ?? 0.5) ? "check" : "proceed",
      confidence: p === undefined ? null : unit(Math.max(p, 1 - p)),
      outcome: w.label === "accept" ? "kept" : w.label === "edit" ? "changed" : "reverted",
      review: null,
    },
  };
}

const zeroCounts = (): Counts => ({ held: 0, steered: 0, asked: 0, answered: 0, sentBack: 0, letThrough: 0 });
const ACT_KEY: Record<Act, keyof Counts> = { held: "held", steered: "steered", "asked you": "asked", "answered for you": "answered", "sent back": "sentBack", "let it through": "letThrough" };

function states(store: Store, dir: string): Map<KindDay["kind"], KindDay["state"]> {
  return new Map(
    kindRows(store, dir).map((r) => [UI[r.ui].kind, r.state === "On" ? (r.suggests ? "suggests" : "on") : r.state === "Ready" ? "ready" : r.state === "Paused" ? "paused" : "learning"] as const),
  );
}

interface Records {
  calls: V3Record[];
  permissions: PermissionRecord[];
  turns: WorkRecord[];
  /** When each review answer was given. */
  reviews: string[];
}

/** Records from after you said yes, within the window, outside paused repos. */
function recordsSince({ store, env }: BuildInput, from: string): Records {
  const paused = new Set(readPausedRepos(env.personifyDir).map((p) => basename(p)));
  const keep = (r: { ts: string; repo?: string }): boolean => r.ts >= from && !(r.repo !== undefined && paused.has(r.repo));
  // A damaged row is left out here, so it can't spoil the numbers of the day it is on.
  const sound = (r: V3Record): boolean => (KINDS as readonly string[]).includes(r.kind) && (r.agent === undefined || AGENTS.includes(r.agent));
  return {
    calls: store.listV3({ since: from }).filter((r) => (r.source === "live" || r.source === "review") && keep(r) && sound(r)),
    permissions: AGENTS.flatMap((a) => readRecords(env.personifyDir, a)).filter((r) => r.source !== "replay" && (r.auto || isUserDecision(r)) && keep(r)),
    turns: store.listWork({ since: from }).filter((w) => w.source !== "history" && keep(w)),
    reviews: store.listV3({ source: "review" }).flatMap((r) => (r.reviewedAt && r.reviewedAt >= from && !(r.repo !== undefined && paused.has(r.repo)) ? [r.reviewedAt] : [])),
  };
}

function days(input: BuildInput, rec: Records, from: string): Day[] {
  const { store, env } = input;
  const date = (ts: string): string => ts.slice(0, 10);
  const errors = readErrors(env.personifyDir);
  const dates = [
    ...new Set([...rec.calls.map((r) => date(r.ts)), ...rec.permissions.map((r) => date(r.ts)), ...rec.turns.map((r) => date(r.ts)), ...rec.reviews.map(date), ...Object.keys(errors).filter((d) => d >= date(from))]),
  ]
    .sort()
    .slice(-MAX_DAYS);
  const state = states(store, env.personifyDir);
  const experiment = loadExperiment(store)?.running === true;
  return dates.map((d): Day => {
    const calls = rec.calls.filter((r) => date(r.ts) === d && r.outcome !== undefined);
    const permissions = rec.permissions.filter((r) => date(r.ts) === d);
    const turns = rec.turns.filter((r) => date(r.ts) === d && r.label);
    const done = zeroCounts();
    const would = zeroCounts();
    const real = calls.filter(isCall);
    for (const r of real) {
      const a = actOf(r);
      (a.would ? would : done)[ACT_KEY[a.act]]++;
    }

    const kinds = new Map<KindDay["kind"], KindDay>();
    const kindDay = (k: KindDay["kind"]): KindDay => {
      let x = kinds.get(k);
      if (!x) kinds.set(k, (x = { kind: k, state: state.get(k) ?? "learning", checked: 0, right: 0, wouldAct: 0, buckets: Array.from({ length: 5 }, () => ({ n: 0, right: 0 })) }));
      return x;
    };
    const score = (k: KindDay["kind"], confidence: number, right: boolean, acts: boolean): void => {
      const x = kindDay(k);
      x.checked++;
      if (right) x.right++;
      if (acts) x.wouldAct++;
      const b = x.buckets[Math.min(4, Math.max(0, Math.floor((confidence - 0.5) * 10 + 1e-9)))]!;
      b.n++;
      if (right) b.right++;
    };
    for (const r of calls) {
      if (r.pCheck === undefined || r.choice === undefined) continue;
      score(r.kind, Math.max(r.pCheck, 1 - r.pCheck), (r.pCheck >= 0.5) === (r.choice === "check"), !r.unsure);
    }
    for (const r of permissions) score(permissionKind(r), Math.max(r.p, 1 - r.p), (r.p >= 0.5) === (r.outcome === "accepted"), wouldAnswer(r));
    for (const [k, s] of state) if (s !== "learning") kindDay(k);

    let arms: Day["experiment"] = null;
    if (experiment) {
      const arm = (name: "on" | "off") => {
        const mine = turns.filter((w) => loadSession(store, w.sessionId).arm === name);
        const sessions = new Set([...calls.filter((r) => r.arm === name).flatMap((r) => r.sessionId ?? []), ...mine.map((w) => w.sessionId)]);
        return { sessions: sessions.size, turns: mine.length, accepted: mine.filter((w) => w.label === "accept").length };
      };
      arms = { on: arm("on"), off: arm("off") };
    }

    const times = new Map<string, number[]>();
    for (const r of calls) {
      if (r.source !== "live" || typeof r.ms !== "number" || !r.agent || !(EVENTS as readonly string[]).includes(r.event ?? "")) continue;
      const k = `${r.agent} ${r.event}`;
      times.set(k, [...(times.get(k) ?? []), r.ms]);
    }
    const latency = [...times].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => {
      const [agent, event] = k.split(" ") as [AgentName, Day["latency"][number]["event"]];
      return { agent, event, n: v.length, p50: round(percentile(v, 0.5)!, 1), p95: round(percentile(v, 0.95)!, 1) };
    });

    return {
      date: d,
      sessions: new Set([...calls.flatMap((r) => r.sessionId ?? []), ...turns.map((w) => w.sessionId)]).size,
      steps: real.length,
      done,
      would,
      kinds: [...kinds.values()],
      rework: { turns: turns.length, reworked: turns.filter((w) => w.label !== "accept").length },
      experiment: arms,
      latency,
      errors: ERROR_CODES.flatMap((code) => (errors[d]?.[code] ? [{ code, n: errors[d]![code]! }] : [])),
      reviewAnswers: rec.reviews.filter((x) => date(x) === d).length,
    };
  });
}

export function buildPayload(input: BuildInput): Built {
  const { state, now } = input;
  const mac = (s: string): string => createHmac("sha256", state.salt!).update(s).digest("hex").slice(0, 16);
  const start = new Date(now.getTime() - WINDOW_DAYS * DAY_MS).toISOString().slice(0, 10);
  const from = state.enabledAt! > start ? state.enabledAt! : start;
  const rec = recordsSince(input, from);

  const sent: Record<string, string> = {};
  const examples: Example[] = [];
  const consented = textOn(state as ShareState);
  const text = consented ? { since: state.textEnabledAt!, names: ownNames(input) } : undefined;
  const candidates = [...rec.calls.flatMap((r) => fromCall(r, text) ?? []), ...rec.permissions.map(fromPermission), ...rec.turns.flatMap((w) => fromTurn(w) ?? [])]
    .sort((a, b) => a.ts.localeCompare(b.ts))
    .slice(-MAX_EXAMPLES);
  for (const c of candidates) {
    const id = mac(`id:${c.key}`);
    const e: Example = { id, date: c.ts.slice(0, 10), repo: c.repo ? mac(`repo:${c.repo}`) : null, ...c.example };
    if (validateExample(e) !== null) continue;
    const said = mac(JSON.stringify(e));
    if (state.sent?.[id] !== said && !(id in sent)) examples.push(e);
    sent[id] = said;
  }

  const install = installBlock(input);
  const daily = days(input, rec, from).filter((d) => validateDay(d) === null);
  const batches: Payload[] = [];
  const head = { schema: SCHEMA_VERSION, ...(consented ? { textConsent: true } : {}), install };
  let batch: Payload = { ...head, days: daily, examples: [] };
  let size = Buffer.byteLength(JSON.stringify(batch));
  for (const e of examples) {
    const more = Buffer.byteLength(JSON.stringify(e)) + 1;
    if (size + more > MAX_PAYLOAD_BYTES) {
      batches.push(batch);
      batch = { ...head, days: [], examples: [] };
      size = Buffer.byteLength(JSON.stringify(batch));
    }
    batch.examples.push(e);
    size += more;
  }
  batches.push(batch);
  return { batches, sent };
}

/** The one way a payload becomes text. Throws if anything in it is outside the schema. */
export function serialize(p: Payload): string {
  const bad = validatePayload(p);
  if (bad) throw new Error(`not sendable: ${bad}`);
  const s = JSON.stringify(p);
  if (Buffer.byteLength(s) > MAX_PAYLOAD_BYTES) throw new Error("not sendable: too large");
  return s;
}
