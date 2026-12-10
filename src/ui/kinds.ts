/**
 * One trust system on screen. Three things earn trust underneath (permission prompts per type and agent,
 * the behaviours, and the per-kind model); here each plain kind gets one state and one progress number.
 *
 *   Learning  guessing silently, keeping score; nothing changes for the agent
 *   Ready     proven; waiting for you to turn it on
 *   On        acts for you
 *   Paused    was on, drifted; back to asking you
 */
import { AGENT_NAMES, AGENTS, permissionModeKey } from "../daemon/agents.js";
import { modeOf, NEVER_AUTO, promotionStatus, PROMOTION, readRecords, type Gates, type TypeStatus } from "../daemon/autoAnswer.js";
import type { Store } from "../daemon/store.js";
import { gatesFor, trustLevel } from "../daemon/trust.js";
import { BEHAVIOUR_KEYS, parseBehaviourKey } from "../engine/behaviour/keys.js";
import { behaviourMode, behaviourStatus } from "../engine/behaviour/ledger.js";
import { WORK_KEY, workStatus } from "../engine/behaviour/work.js";
import type { AgentName, DecisionType } from "../shared/schema.js";
import { kindAsType, kindStatus, modeKey, READY, v3Mode } from "../v3/trust.js";
import { pausedNote } from "./paused.js";
import { pct, UI, UI_KINDS, uiOfCategory, type UiKind } from "./words.js";

export type State = "Learning" | "Ready" | "On" | "Paused";

/** One thing underneath a kind that can earn trust and be switched. */
export interface Part {
  ui: UiKind;
  /** Switch it on (only called when ready) or off. */
  set(mode: "auto" | "shadow"): void;
  on: boolean;
  ready: boolean;
  /** "always yours": it can never be switched on. */
  locked?: boolean;
  /** Where it applies, when that isn't everywhere / Claude Code. */
  where?: string;
  /** The binding requirement: have of need. */
  have: number;
  need: number;
  /** Right of the ones it would have acted on. */
  right: number;
  acted: number;
  needPrecision: number;
}

export interface Row {
  ui: UiKind;
  label: string;
  state: State;
  /** 0 to 1, for the bar and for sorting. */
  progress: number;
  /** "9 of 30", "right 58 of 58", ... */
  detail: string;
  /** Kinds that can never act. */
  locked: boolean;
  parts: Part[];
}

const ratio = (have: number, need: number): number => (need > 0 ? Math.min(1, Math.max(0, have / need)) : 1);

/** The tightest of several requirements. */
function binding(reqs: [have: number, need: number][]): { have: number; need: number } {
  const [have, need] = [...reqs].sort((a, b) => ratio(...a) - ratio(...b))[0]!;
  return { have: Math.min(have, need), need };
}

const fromStatus = (s: TypeStatus, g: Gates): Pick<Part, "have" | "need" | "right" | "acted" | "needPrecision"> => {
  // History first, then the answers only you can give from here on.
  const b = s.labelled < g.minLabelled ? { have: s.labelled, need: g.minLabelled } : binding([[s.labelled, g.minLabelled], [s.wouldAct, g.minWouldAct], [s.liveShadow, g.minLive]]);
  return { ...b, right: s.rightWhenActing, acted: s.wouldAct, needPrecision: g.minPrecision };
};

const PERMISSION_TYPES: DecisionType[] = ["ask_or_proceed", "scope", "file_placement", "library_choice", "done_ness"];

function permissionParts(store: Store, dir: string): Part[] {
  const out: Part[] = [];
  const modes = store.listBehaviourModes();
  for (const agent of AGENTS) {
    const records = readRecords(dir, agent);
    for (const type of PERMISSION_TYPES) {
      if (NEVER_AUTO.has(type)) continue;
      const level = trustLevel(store, type);
      const key = permissionModeKey(agent, type);
      const repos = modes.filter((m) => m.name === key && m.repo !== "" && m.mode === "auto").map((m) => m.repo);
      const everywhere = agent === "claude_code" ? modeOf(store, type) === "auto" : modes.some((m) => m.name === key && m.repo === "" && m.mode === "auto");
      const mine = records.filter((r) => r.type === type);
      // Claude Code's routine prompts are always listed, so the count starts at "0 of 50".
      if (!mine.length && !everywhere && !repos.length && !(agent === "claude_code" && type === "ask_or_proceed")) continue;
      const gates = gatesFor(level);
      const s = promotionStatus(records, type, gates);
      out.push({
        ui: "prompts",
        on: everywhere || repos.length > 0,
        ready: s.ready && level !== "always_me",
        ...(level === "always_me" ? { locked: true } : {}),
        ...(agent === "claude_code" ? (everywhere || !repos.length ? {} : { where: repos.join(", ") }) : { where: AGENT_NAMES[agent] }),
        ...fromStatus(s, gates),
        set(mode) {
          if (mode === "shadow") {
            for (const m of store.listBehaviourModes().filter((m) => m.name === key && m.mode === "auto")) store.setBehaviourMode(key, m.repo, "shadow");
          }
          if (agent === "claude_code") {
            const prev = store.listAutonomy().find((a) => a.decisionType === type);
            store.upsertAutonomy({ ...(prev ?? { decisionType: type, sampleSize: s.labelled }), decisionType: type, mode });
          } else if (mode === "auto") store.setBehaviourMode(key, "", mode);
        },
      });
    }
  }
  return out;
}

function behaviourParts(store: Store): Part[] {
  return BEHAVIOUR_KEYS.flatMap((name): Part[] => {
    const { behaviour, category } = parseBehaviourKey(name)!;
    const records = store.listBehaviour({ behaviour, category });
    const modes = store.listBehaviourModes().filter((m) => m.name === name && m.mode === "auto");
    const repos = modes.map((m) => m.repo);
    if (!records.length && !modes.length) return [];
    const level = trustLevel(store, category);
    const s = behaviourStatus(store, name);
    return [
      {
        ui: behaviour === "done" ? "done" : uiOfCategory(category),
        on: modes.some((m) => behaviourMode(store, name, m.repo || undefined) === "auto"),
        ready: s.ready,
        ...(level === "always_me" ? { locked: true } : {}),
        ...(repos.length && !repos.includes("") ? { where: repos.join(", ") } : {}),
        ...fromStatus(s, gatesFor(level)),
        set(mode) {
          if (mode === "auto") store.setBehaviourMode(name, "", mode);
          else for (const m of store.listBehaviourModes().filter((m) => m.name === name && m.mode === "auto")) store.setBehaviourMode(name, m.repo, "shadow");
        },
      },
    ];
  });
}

function workParts(store: Store): Part[] {
  const modes = store.listBehaviourModes().filter((m) => m.name === WORK_KEY && m.mode === "auto");
  const s = workStatus(store);
  if (!s.labelled && !modes.length) return [];
  const g = PROMOTION;
  return [
    {
      ui: "scope",
      on: modes.length > 0,
      ready: s.ready,
      ...fromStatus(s as TypeStatus, g),
      set(mode) {
        if (mode === "auto") store.setBehaviourMode(WORK_KEY, "", mode);
        else for (const m of store.listBehaviourModes().filter((m) => m.name === WORK_KEY && m.mode === "auto")) store.setBehaviourMode(WORK_KEY, m.repo, "shadow");
      },
    },
  ];
}

interface KindPart extends Part {
  /** Switched on, but no longer proven: it does not act. */
  drifted: boolean;
}

function kindParts(store: Store): KindPart[] {
  const modes = store.listBehaviourModes();
  return UI_KINDS.map((ui): KindPart => {
    const kind = UI[ui].kind;
    const s = kindStatus(store, kind);
    const locked = trustLevel(store, kindAsType(kind)) === "always_me";
    const autoRepos = modes.filter((m) => m.name === modeKey(kind) && m.mode === "auto").map((m) => m.repo);
    const switched = v3Mode(store, kind) === "auto" || autoRepos.length > 0;
    const b = s.labelled < READY.minLabelled ? { have: s.labelled, need: READY.minLabelled } : binding([[s.labelled, READY.minLabelled], [s.confident, READY.minConfident]]);
    return {
      ui,
      on: switched && s.ready && !locked,
      drifted: switched && !s.ready && !locked,
      ready: s.ready && !locked,
      ...(locked ? { locked: true } : {}),
      ...(autoRepos.length && !autoRepos.includes("") ? { where: autoRepos.join(", ") } : {}),
      ...b,
      right: s.precision === null ? 0 : Math.round(s.precision * s.confident),
      acted: s.confident,
      needPrecision: READY.minPrecision,
      set(mode) {
        if (mode === "auto") store.setBehaviourMode(modeKey(kind), "", mode);
        else for (const m of store.listBehaviourModes().filter((m) => m.name === modeKey(kind) && m.mode === "auto")) store.setBehaviourMode(m.name, m.repo, "shadow");
      },
    };
  });
}

// ─── the list ──────────────────────────────────────────────────────────

const score = (p: Part): number => {
  if (p.ready) return 2 + p.acted / 1e6;
  const r = ratio(p.have, p.need);
  // Enough cases but not right often enough is further along than too few, and never "full".
  return Math.min(r, 0.9) + p.have / 1e6;
};

function detailOf(state: State, best: Part): string {
  const rightOf = `right ${best.right} of ${best.acted}`;
  if (best.locked && state === "Learning") return "always your call";
  if (state === "Ready" || state === "On") return best.acted ? rightOf : "proven";
  if (best.have < best.need) return `${best.have} of ${best.need}`;
  if (!best.acted) return "not sure enough yet";
  return best.right / best.acted < best.needPrecision ? `${rightOf}, needs ${pct(best.needPrecision)}%+` : `${rightOf}, not sure enough yet`;
}

/** Every kind, in a fixed order. Read-only. */
export function kindRows(store: Store, dir: string): Row[] {
  const kinds = kindParts(store);
  const all: Part[] = [...permissionParts(store, dir), ...behaviourParts(store), ...workParts(store), ...kinds];
  return UI_KINDS.map((ui): Row => {
    const parts = all.filter((p) => p.ui === ui);
    const best = [...parts].sort((a, b) => score(b) - score(a))[0]!;
    const on = parts.filter((p) => p.on);
    const drifted = kinds.some((k) => k.ui === ui && k.drifted);
    const locked = parts.every((p) => p.locked);
    const ready = parts.some((p) => p.ready && !p.on);
    const state: State = on.length ? "On" : ready ? "Ready" : drifted || pausedNote(store, ui) ? "Paused" : "Learning";
    const shown = state === "On" ? [...on].sort((a, b) => b.acted - a.acted)[0]! : best;
    return {
      ui,
      label: UI[ui].label,
      state,
      progress: state === "On" || state === "Ready" ? 1 : locked ? 0 : ratio(best.have, best.need) >= 1 ? 0.9 : ratio(best.have, best.need),
      detail: detailOf(state, shown),
      locked,
      parts,
    };
  });
}

/** Most worth looking at first: ready, on, paused, then by how far along. */
export function byProgress(rows: Row[]): Row[] {
  const rank: Record<State, number> = { Ready: 0, On: 1, Paused: 2, Learning: 3 };
  return [...rows].sort((a, b) => rank[a.state] - rank[b.state] || Number(a.locked) - Number(b.locked) || b.progress - a.progress);
}

/** "right 41 of 43 lately, needs 30 and 85%+" */
export function longDetail(r: Row): string {
  const best = [...r.parts].sort((a, b) => score(b) - score(a))[0]!;
  if (r.locked) return "always your call";
  if (r.state === "On" || r.state === "Ready") return r.detail;
  const right = best.acted ? `right ${best.right} of ${best.acted} lately, ` : "";
  return `${right}${best.have < best.need ? `${best.have} of ${best.need} so far` : `${best.need} seen`}, needs ${best.need} and ${pct(best.needPrecision)}%+`;
}

export const agentLabel = (a: AgentName | undefined): string => AGENT_NAMES[a ?? "claude_code"];
