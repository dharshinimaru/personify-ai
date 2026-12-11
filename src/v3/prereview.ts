/**
 * Pre-review before hand-off. At Stop, after a turn that changed files: predict whether the user will
 * accept it or send it back, and why, from features of the turn. If it's likely to be sent back, and
 * "calling it done" has earned trust, block the stop with a specific fix list. At most two loops a turn,
 * then hand off with the concerns flagged in the log. In shadow, record the prediction; the user's next
 * message labels it.
 *
 * Features (each from the turn's tool calls, never the content of an edit; TODO is one boolean):
 *   scope creep      files changed vs the user's usual accepted turn
 *   rename           a mv / git mv in the turn
 *   no end-to-end    nothing ran after the last edit
 *   uncommitted      edits and no commit in the turn
 *   todo             TODO/FIXME in what the agent wrote
 *   new dependency   a manifest edit or an install
 *   docs not updated 3+ code files changed, no doc touched
 *   pattern mismatch files in folders this repo's earlier work never touched
 *   size             characters written vs the usual accepted turn
 */
import { dirname, isAbsolute, relative } from "node:path";
import { expandPatches } from "../daemon/normalize/applyPatch.js";
import { redactCommand } from "../daemon/normalize/redactCommand.js";
import type { Store } from "../daemon/store.js";
import { isReadOnlyBash } from "../engine/activity.js";
import { turnChange } from "../engine/behaviour/workLive.js";
import type { AgentEvent } from "../shared/schema.js";
import type { GitSnapshot } from "../ingest/gitTurns.js";
import { episodeChange, labelEpisode } from "../ingest/workLabels.js";
import { pathOf, relPath, type Episode, type SessionHistory } from "../ingest/episodes.js";
import { SOURCE_WEIGHT, type V3Record } from "./record.js";
import { kindOfAction } from "./taxonomy.js";
import { earned } from "./trust.js";
import { suggestsKind } from "./autonomy.js";

export const MAX_LOOPS = 2;

export interface Raw {
  files: number;
  folders: number;
  chars: number;
  rename: number;
  noRun: number;
  uncommitted: number;
  todo: number;
  newDep: number;
  docsMissing: number;
  newFolders: number;
}

export const FEATURES = ["scope creep", "rename not asked for", "no end-to-end run", "uncommitted changes", "TODO left", "new dependency", "docs not updated", "pattern mismatch", "size"] as const;
const D = FEATURES.length;
export type FeatureName = (typeof FEATURES)[number];
/** P(push back) at which a turn is sent back (P(accept) below 0.5). `v3_pre_threshold` overrides it. */
export const PRE_THRESHOLD = 0.5;
export function preThreshold(store: Pick<Store, "getKv">): number {
  const t = Number(store.getKv("v3_pre_threshold") ?? PRE_THRESHOLD);
  return t >= 0.3 && t < 1 ? t : PRE_THRESHOLD;
}

/** Fix-list sentence for each feature. */
const FIX: Record<(typeof FEATURES)[number], (r: Raw, m: Usual) => string> = {
  "scope creep": (r, m) => `scope: ${r.files} files changed where you usually keep it to about ${Math.max(1, Math.round(m.files))}. Drop whatever the task didn't ask for`,
  "rename not asked for": () => "an extra rename (mv) that wasn't asked for. Put the original names back unless the task needs the rename",
  "no end-to-end run": () => "you never ran it end to end after the last edit. Run it and confirm it works",
  "uncommitted changes": () => "changes are left uncommitted. Commit them the way you usually want",
  "TODO left": () => "TODOs left in the code you wrote. Finish them or remove them",
  "new dependency": () => "a new dependency was added. Remove it unless the task needs it, and say so if it does",
  "docs not updated": () => "code changed in several files but no docs were touched. Update the docs that cover this",
  "pattern mismatch": (r) => `${r.newFolders} file(s) in folders this repo hasn't used before. Move them to where similar files already live`,
  size: (r, m) => `the change is much bigger than usual (about ${Math.round(r.chars / Math.max(1, m.chars))}× your typical turn). Cut it down to what was asked`,
};

export interface Usual {
  files: number;
  chars: number;
}

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

export function featureVector(r: Raw, m: Usual): number[] {
  return [
    clamp01(Math.log2(Math.max(1, r.files) / Math.max(1, m.files)) / 2),
    r.rename ? 1 : 0,
    r.noRun ? 1 : 0,
    r.uncommitted ? 1 : 0,
    r.todo ? 1 : 0,
    r.newDep ? 1 : 0,
    r.docsMissing ? 1 : 0,
    clamp01(r.newFolders / 2),
    clamp01(Math.log2(Math.max(1, r.chars) / Math.max(1, m.chars)) / 3),
  ];
}

// ─── facts about a turn ─────────────────────────────────────────────

export interface Step {
  tool: string;
  path?: string;
  /** Redacted. */
  command?: string;
  created?: boolean;
  chars?: number;
}

const DOC = /\.(md|mdx|rst|adoc)$|(^|\/)(docs?|documentation)\//i;
const TEST = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[a-z]+$/i;
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** From the steps of one turn, in order. `todo` comes from the content, counted by the caller; `gitFiles` adds what no edit tool shows. */
export function rawFrom(steps: Step[], todo: boolean, knownFolders: Set<string>, gitFiles: { path: string; added: number }[] = []): Raw {
  const edits = steps.filter((s) => EDIT_TOOLS.has(s.tool) && s.path);
  const files = new Set(edits.map((s) => s.path!));
  const unseen = gitFiles.filter((g) => !files.has(g.path));
  for (const g of unseen) files.add(g.path);
  const folders = new Set([...files].map((f) => dirname(f)));
  let lastEdit = -1;
  steps.forEach((s, i) => {
    if (EDIT_TOOLS.has(s.tool)) lastEdit = i;
  });
  const cmds = steps.map((s) => s.command ?? "");
  const code = [...files].filter((f) => !DOC.test(f) && !TEST.test(f));
  return {
    files: files.size,
    folders: folders.size,
    chars: edits.reduce((n, s) => n + (s.chars ?? 0), 0) + unseen.reduce((n, g) => n + g.added, 0),
    rename: cmds.some((c) => /(^|[;&|]\s*)(git\s+mv|mv)\b/.test(c)) ? 1 : 0,
    noRun: edits.length > 0 && !steps.some((s, i) => i > lastEdit && /^(Bash|Shell)$/.test(s.tool) && s.command && !isReadOnlyBash(s.command)) ? 1 : 0,
    uncommitted: files.size > 0 && !cmds.some((c) => /\bgit\s+commit\b/.test(c)) ? 1 : 0,
    todo: todo ? 1 : 0,
    newDep: steps.some((s) => kindOfAction({ tool: s.tool, ...(s.command ? { command: s.command } : {}), ...(s.path ? { path: s.path } : {}) }) === "dependency") ? 1 : 0,
    docsMissing: code.length >= 3 && ![...files].some((f) => DOC.test(f)) ? 1 : 0,
    newFolders: [...folders].filter((f) => knownFolders.size > 0 && !knownFolders.has(f)).length,
  };
}

const TODO_WORDS = /\b(TODO|FIXME|XXX)\b/;
export const hasTodo = (s: unknown): boolean => typeof s === "string" && TODO_WORDS.test(s);

/** Steps of a past turn (raw, in memory). */
export function stepsFromEpisode(e: Episode): { steps: Step[]; todo: boolean } {
  const failed = new Set(e.failed ?? []);
  let todo = false;
  const steps: Step[] = [];
  for (const a of e.actions) {
    if (failed.has(a.id)) continue;
    const i = a.input && typeof a.input === "object" ? (a.input as Record<string, unknown>) : {};
    const path = pathOf(a.input);
    const added = [i.new_string, i.content].filter((x): x is string => typeof x === "string");
    if (added.some(hasTodo)) todo = true;
    steps.push({
      tool: a.name,
      ...(path ? { path: relPath(path, e.cwd) } : {}),
      ...(a.name === "Bash" && typeof i.command === "string" ? { command: redactCommand(i.command).command } : {}),
      ...(a.name === "Write" ? { created: true } : {}),
      chars: added.reduce((n, s) => n + s.length, 0),
    });
  }
  return { steps, todo };
}

/** Steps of the live turn, from the stored (sanitized) events since the user's last prompt. */
export function stepsFromEvents(events: AgentEvent[], root: string): Step[] {
  let start = 0;
  events.forEach((e, i) => {
    if (e.kind === "prompt_submit") start = i + 1;
  });
  const steps: Step[] = [];
  const here = expandPatches(events.slice(start));
  const post = here.filter((e) => e.kind === "post_tool" && e.tool);
  const use = post.length ? post.filter((e) => !e.toolFailed) : here.filter((e) => e.kind === "pre_tool" && e.tool);
  for (const e of use) {
    const t = e.tool!;
    const raw = t.input.file_path ?? t.input.path ?? t.input.notebook_path;
    const path = typeof raw === "string" && raw ? (isAbsolute(raw) ? relative(root, raw) : raw) : undefined;
    const chars = ["content_len", "new_string_len", "new_source_len"].reduce((n, k) => n + (typeof t.input[k] === "number" ? (t.input[k] as number) : 0), 0);
    steps.push({ tool: t.name, ...(path ? { path } : {}), ...(typeof t.input.command === "string" ? { command: t.input.command } : {}), ...(t.name === "Write" ? { created: true } : {}), chars });
  }
  return steps;
}

// ─── the learned model ──────────────────────────────────────────────

export interface PreExample {
  id: string;
  ts: string;
  repo?: string;
  sessionId?: string;
  raw: Raw;
  /** 1 = the user edited or rejected the turn. */
  y: number;
  w: number;
}

export interface PreModel {
  w: number[];
  b: number;
  usual: Usual;
  n: number;
  rate: number;
}

const sigmoid = (z: number): number => 1 / (1 + Math.exp(-z));

/** L2-penalised logistic regression (Newton); the intercept is not penalised. */
export function fitLogistic(X: number[][], y: number[], w8: number[], lambda = 2): { w: number[]; b: number } {
  const d = X[0]?.length ?? D;
  let w = new Array<number>(d).fill(0);
  let b = 0;
  for (let it = 0; it < 40; it++) {
    const g = new Array<number>(d + 1).fill(0);
    const H = Array.from({ length: d + 1 }, () => new Array<number>(d + 1).fill(0));
    for (let i = 0; i < X.length; i++) {
      const x = [...X[i]!, 1];
      const z = x.reduce((s, v, j) => s + v * (j < d ? w[j]! : b), 0);
      const p = sigmoid(z);
      const r = (w8[i] ?? 1) * p * (1 - p);
      for (let j = 0; j <= d; j++) {
        g[j]! += (w8[i] ?? 1) * (p - y[i]!) * x[j]!;
        for (let k = 0; k <= d; k++) H[j]![k]! += r * x[j]! * x[k]!;
      }
    }
    for (let j = 0; j < d; j++) {
      g[j]! += lambda * w[j]!;
      H[j]![j]! += lambda;
    }
    H[d]![d]! += 1e-6;
    const step = solve(H, g);
    let move = 0;
    for (let j = 0; j < d; j++) (w[j] = w[j]! - step[j]!, (move += Math.abs(step[j]!)));
    b -= step[d]!;
    move += Math.abs(step[d]!);
    if (move < 1e-7) break;
  }
  return { w, b };
}

function solve(A: number[][], bv: number[]): number[] {
  const n = bv.length;
  const M = A.map((r, i) => [...r, bv[i]!]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[p]![c]!)) p = r;
    [M[c], M[p]] = [M[p]!, M[c]!];
    const piv = M[c]![c]! || 1e-9;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r]![c]! / piv;
      for (let k = c; k <= n; k++) M[r]![k]! -= f * M[c]![k]!;
    }
  }
  return M.map((r, i) => r[n]! / (r[i]! || 1e-9));
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)]! : 1;
};

export function trainPre(ex: PreExample[]): PreModel {
  const accepted = ex.filter((e) => e.y === 0);
  const usual: Usual = { files: median(accepted.map((e) => e.raw.files)) || 1, chars: median(accepted.map((e) => e.raw.chars)) || 1 };
  if (ex.length < 12) return { w: new Array<number>(D).fill(0), b: Math.log((ex.filter((e) => e.y).length + 1) / (ex.filter((e) => !e.y).length + 1)), usual, n: ex.length, rate: (ex.filter((e) => e.y).length + 1) / (ex.length + 2) };
  const X = ex.map((e) => featureVector(e.raw, usual));
  const fit = fitLogistic(X, ex.map((e) => e.y), ex.map((e) => e.w));
  return { ...fit, usual, n: ex.length, rate: (ex.filter((e) => e.y).length + 1) / (ex.length + 2) };
}

export const pPush = (m: PreModel, r: Raw): number => sigmoid(m.b + featureVector(r, m.usual).reduce((s, v, i) => s + v * m.w[i]!, 0));

export interface Reason {
  feature: (typeof FEATURES)[number];
  contribution: number;
  fix: string;
}

/** The features pushing P(push back) up, biggest first. */
export function reasons(m: PreModel, r: Raw, min = 0.15): Reason[] {
  const v = featureVector(r, m.usual);
  return FEATURES.map((f, i) => ({ feature: f, contribution: m.w[i]! * v[i]!, fix: FIX[f](r, m.usual) }))
    .filter((x) => x.contribution >= min)
    .sort((a, b) => b.contribution - a.contribution)
    .slice(0, 4);
}

// ─── history and the store ──────────────────────────────────────────

/** Past turns that changed files and were labelled by what the user did next. */
export function examplesFromHistory(history: SessionHistory[]): PreExample[] {
  const out: PreExample[] = [];
  const seen = new Set<string>();
  const known = new Map<string, Set<string>>(); // repo → folders of earlier turns
  const ordered = history.flatMap((s) => s.episodes).sort((a, b) => a.start.localeCompare(b.start));
  for (const e of ordered) {
    const change = episodeChange(e);
    if (!change) continue;
    const id = `pr:${e.sessionId}:${e.start}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const folders = known.get(e.repo) ?? new Set<string>();
    const { steps, todo } = stepsFromEpisode(e);
    const raw = rawFrom(steps, todo, folders, e.gitFiles);
    for (const f of change.files) folders.add(dirname(f));
    known.set(e.repo, folders);
    const label = labelEpisode(e, change.files);
    if (!label) continue;
    out.push({ id, ts: e.start, ...(e.repo ? { repo: e.repo } : {}), sessionId: e.sessionId, raw, y: label === "accept" ? 0 : 1, w: SOURCE_WEIGHT.history });
  }
  return out;
}

const RAW_KEYS: (keyof Raw)[] = ["files", "folders", "chars", "rename", "noRun", "uncommitted", "todo", "newDep", "docsMissing", "newFolders"];

/** Pre-review examples as v3 records (excluded from the consult model by `features.prereview`). */
export function toRecord(x: PreExample, source: "history" | "live" | "review"): V3Record {
  return {
    id: `pre:${x.id}`,
    kind: "done",
    ...(x.repo ? { repo: x.repo } : {}),
    ...(x.sessionId ? { sessionId: x.sessionId } : {}),
    ts: x.ts,
    context: `pre-review: ${x.raw.files} files in ${x.raw.folders} folders`,
    features: { prereview: 1, ...Object.fromEntries(RAW_KEYS.map((k) => [k, x.raw[k]])) },
    options: ["proceed", "check"],
    choice: x.y ? "check" : "proceed",
    source,
    weight: SOURCE_WEIGHT[source],
  };
}

export function exampleOf(r: V3Record): PreExample | undefined {
  if (!r.features.prereview || r.choice === undefined) return undefined;
  const raw = Object.fromEntries(RAW_KEYS.map((k) => [k, Number(r.features[k] ?? 0)])) as unknown as Raw;
  return { id: r.id, ts: r.ts, ...(r.repo ? { repo: r.repo } : {}), ...(r.sessionId ? { sessionId: r.sessionId } : {}), raw, y: r.choice === "check" ? 1 : 0, w: r.weight };
}

const cache = new WeakMap<Store, { n: number; model: PreModel }>();

export function preModelFor(store: Store): PreModel {
  const recs = store.listV3().filter((r) => r.features.prereview && r.choice !== undefined);
  const hit = cache.get(store);
  if (hit && hit.n === recs.length) return hit.model;
  const model = trainPre(recs.flatMap((r) => exampleOf(r) ?? []));
  cache.set(store, { n: recs.length, model });
  return model;
}

/** Folders of this repo's earlier work. */
export function knownFolders(store: Store, repo: string | undefined): Set<string> {
  const out = new Set<string>();
  try {
    for (const w of store.listWork(repo ? { repo } : {})) for (const f of w.files) out.add(dirname(f));
  } catch {
    /* none */
  }
  return out;
}

// ─── the Stop hook ──────────────────────────────────────────────────

export interface PreReviewResult {
  /** The message that sends the agent back, when it may. */
  block?: string;
  /** Suggests-only: one line for the user. Nothing is sent back. */
  note?: string;
  pPush?: number;
  reasons: Reason[];
}

interface Deps {
  store: Store;
  name?: string;
}
interface Input {
  event: AgentEvent;
  raw: unknown;
  info: { root?: string; repo?: string };
}
interface SessionLike {
  loops: number;
  todo?: boolean;
  allowed?: string[];
  git?: GitSnapshot;
}

/** Decides, and records the prediction (labelled later by the user's next message). */
export async function preReview(d: Deps, i: Input, st: SessionLike, send: boolean, arm: "on" | "off" = "on"): Promise<PreReviewResult> {
  const { event } = i;
  const root = i.info.root ?? event.cwd;
  const found = turnChange(d.store.listEventsBySession(event.sessionId), root, st.git);
  if (!found) return { reasons: [] };
  const m = preModelFor(d.store);
  const steps = stepsFromEvents(d.store.listEventsBySession(event.sessionId), root);
  const raw = rawFrom(steps, st.todo === true, knownFolders(d.store, event.repo), found.gitFiles);
  const p = pPush(m, raw);
  // What they asked for in so many words is never held against the work.
  const why = reasons(m, raw).filter((x) => !st.allowed?.includes(x.feature));
  const threshold = preThreshold(d.store);
  const would = send && p >= threshold && why.length > 0 && st.loops < MAX_LOOPS;
  const mayBlock = would && earned(d.store, "done", event.repo);
  // Said to you, and only where it can be seen (Claude Code and Codex show it).
  const note = would && !mayBlock && event.agent !== "cursor" && suggestsKind(d.store, "done", "done_ness", event.repo) ? `Personify (suggestion): you may send this back: ${why[0]!.fix}` : undefined;
  const id = `pre:${event.id}`;
  const rec: V3Record = {
    ...toRecord({ id: event.id, ts: event.timestamp, ...(event.repo ? { repo: event.repo } : {}), sessionId: event.sessionId, raw, y: 0, w: SOURCE_WEIGHT.live }, "live"),
    id,
    ...(note ? { features: { ...toRecord({ id: event.id, ts: event.timestamp, raw, y: 0, w: SOURCE_WEIGHT.live }, "live").features, suggested: 1 } } : {}),
    event: "stop",
    agent: event.agent,
    arm,
    outcome: note ? "ask" : "pre_review",
    pCheck: Math.round(p * 1000) / 1000,
    confidence: Math.round(Math.max(p, 1 - p) * 1000) / 1000,
    unsure: p > 0.3 && p < 0.7,
    worth: why.length > 0 && p >= 0.3,
    reason: mayBlock
      ? `sent back, you'd likely reject this: ${why.map((x) => x.feature).join(", ")}`
      : `${p >= 0.5 ? "handed off, you may send this back" : "handed off, you'll likely accept"} (${Math.round(p * 100)}% sent back)${why.length ? `; concerns: ${why.map((x) => x.feature).join(", ")}` : ""}`,
    ...(mayBlock || note ? {} : { shadow: true }),
  };
  delete (rec as Partial<V3Record>).choice; // labelled by the user's next message
  d.store.upsertV3(rec);
  if (!mayBlock) return { pPush: p, reasons: why, ...(note ? { note } : {}) };
  st.loops++;
  const lines = [`Personify: ${d.name ?? "the user"} would likely send this back (${Math.round(p * 100)}%). Fix before handing off:`, ...why.map((x, k) => `${k + 1}. ${x.fix}`), "Then finish. This check runs at most twice."];
  return { block: lines.join("\n"), pPush: p, reasons: why };
}

// ─── the offline estimate ───────────────────────────────────────────

export interface Estimate {
  n: { train: number; test: number };
  reworkRate: { train: number; test: number };
  cut: number | null;
  flagged: number;
  caught: number;
  precision: number | null;
  recall: number | null;
  flagRate: number;
  randomPrecision: number | null;
  verdict: "useful" | "not_useful_yet" | "not_enough_data";
  note: string;
}

/** Pre-registered in V3-EXPERIMENT.md section 3. Time split; the cut is chosen on the training part with 5-fold cross-fitting. */
export function estimateOffline(ex: PreExample[]): Estimate {
  const sorted = [...ex].sort((a, b) => a.ts.localeCompare(b.ts));
  const cut = Math.floor(sorted.length * 0.7);
  const train = sorted.slice(0, cut);
  const test = sorted.slice(cut);
  const rate = (xs: PreExample[]): number => (xs.length ? xs.filter((x) => x.y).length / xs.length : 0);
  const base = { n: { train: train.length, test: test.length }, reworkRate: { train: rate(train), test: rate(test) } };
  if (test.length < 30 || train.length < 30) return { ...base, cut: null, flagged: 0, caught: 0, precision: null, recall: null, flagRate: 0, randomPrecision: null, verdict: "not_enough_data", note: `only ${train.length} train and ${test.length} test turns; the rule needs 30 test turns` };
  // Cross-fitted training predictions.
  const folds = 5;
  const cross: { p: number; y: number }[] = [];
  for (let f = 0; f < folds; f++) {
    const inner = train.filter((_, i) => i % folds !== f);
    const held = train.filter((_, i) => i % folds === f);
    const m = trainPre(inner);
    for (const x of held) cross.push({ p: pPush(m, x.raw), y: x.y });
  }
  let chosen: number | null = null;
  const base0 = rate(train);
  const cands = [...new Set(cross.map((c) => c.p))].sort((a, b) => a - b);
  for (const c of cands) {
    const sel = cross.filter((x) => x.p >= c);
    if (sel.length >= 10 && sel.filter((x) => x.y).length / sel.length >= 1.5 * base0 && sel.filter((x) => x.y).length > 0) {
      chosen = c;
      break; // lowest cut that qualifies = most flags
    }
  }
  const model = trainPre(train);
  const reworked = test.filter((x) => x.y).length;
  if (chosen === null) return { ...base, cut: null, flagged: 0, caught: 0, precision: null, recall: 0, flagRate: 0, randomPrecision: base.reworkRate.test, verdict: "not_useful_yet", note: "no cut on the training part reached 1.5x the rework rate with 10+ flagged turns, so it flags nothing" };
  const flaggedSet = test.filter((x) => pPush(model, x.raw) >= chosen!);
  const caught = flaggedSet.filter((x) => x.y).length;
  const precision = flaggedSet.length ? caught / flaggedSet.length : null;
  const recall = reworked ? caught / reworked : null;
  const useful = precision !== null && recall !== null && precision >= 1.3 * base.reworkRate.test && recall >= 0.2 && flaggedSet.length + reworked >= 30;
  return { ...base, cut: chosen, flagged: flaggedSet.length, caught, precision, recall, flagRate: flaggedSet.length / test.length, randomPrecision: base.reworkRate.test, verdict: useful ? "useful" : "not_useful_yet", note: "an estimate: labels are what happened without pre-review" };
}
