/**
 * `personify experiment`: does Personify help? Sessions alternate between on and off (off = everything
 * is computed and logged, nothing is sent to the agent). Never more than half the sessions are off.
 * The rule that reads the result is pre-registered in V3-EXPERIMENT.md section 2.
 */
import type { Store } from "../daemon/store.js";
import type { WorkRecord } from "../engine/behaviour/workTypes.js";
import { loadSession, saveSession } from "./session.js";

export const EXPERIMENT_KEY = "v3_experiment";
/** The pre-registered sample sizes (sessions and labelled turns per arm) and effect size. */
export const NEEDED = { sessions: 20, turns: 30, effect: 0.05 };

export type Arm = "on" | "off";

export interface ExperimentState {
  running: boolean;
  unit: "session" | "repo";
  startedAt: string;
  stoppedAt?: string;
  /** Sessions assigned so far. */
  on: number;
  off: number;
  /** repo → arm (unit "repo"). */
  repos: Record<string, Arm>;
}

export function loadExperiment(store: Pick<Store, "getKv">): ExperimentState | undefined {
  try {
    const raw = store.getKv(EXPERIMENT_KEY);
    return raw ? (JSON.parse(raw) as ExperimentState) : undefined;
  } catch {
    return undefined;
  }
}

const save = (store: Pick<Store, "setKv">, e: ExperimentState): void => store.setKv(EXPERIMENT_KEY, JSON.stringify(e));

export function startExperiment(store: Store, unit: "session" | "repo", now: Date = new Date()): ExperimentState {
  const e: ExperimentState = { running: true, unit, startedAt: now.toISOString(), on: 0, off: 0, repos: {} };
  save(store, e);
  return e;
}

export function stopExperiment(store: Store, now: Date = new Date()): ExperimentState | undefined {
  const e = loadExperiment(store);
  if (!e) return undefined;
  const s = { ...e, running: false, stoppedAt: now.toISOString() };
  save(store, s);
  return s;
}

/** The arm for a session, assigned the first time the session is seen and fixed afterwards. */
export function armFor(store: Store, sessionId: string, repo?: string): Arm {
  try {
    const st = loadSession(store, sessionId);
    if (st.arm) return st.arm;
    const e = loadExperiment(store);
    if (!e?.running) return "on";
    let arm: Arm = e.on <= e.off ? "on" : "off";
    if (e.unit === "repo" && repo) {
      const known = e.repos[repo];
      arm = known ?? arm;
      // A repo's arm sticks, but never let off sessions pass half.
      if (arm === "off" && e.off + 1 > e.on + 1) arm = "on";
      e.repos[repo] = e.repos[repo] ?? arm;
    }
    e[arm]++;
    save(store, e);
    saveSession(store, sessionId, { ...st, arm });
    return arm;
  } catch {
    return "on";
  }
}

export interface ArmStats {
  sessions: number;
  turns: number;
  accepted: number;
  /** Minutes from hand-off to the user's next action, median. */
  medianMinutes: number | null;
  asks: number;
  drift: number;
  loops: number;
}

export interface ExperimentResult {
  state: ExperimentState | undefined;
  on: ArmStats;
  off: ArmStats;
  /** on minus off, share accepted without changes. */
  diff: { delta: number; low: number; high: number } | null;
  verdict: "helps" | "hurts" | "no_detectable_effect" | "not_enough";
  /** For the headline. */
  acceptedOn: number | null;
  acceptedOff: number | null;
  have: { on: number; off: number };
}

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};

/** Reads the result from what was logged: work turns (labelled) and v3 calls per session, split by the session's arm. */
export function experimentResult(store: Pick<Store, "getKv" | "listWork" | "listV3">): ExperimentResult {
  const state = loadExperiment(store);
  const since = state?.startedAt ?? "9999";
  const armOf = (id: string): Arm | undefined => {
    try {
      const raw = store.getKv(`v3:s:${id}`);
      const a = raw ? (JSON.parse(raw) as { arm?: Arm }).arm : undefined;
      return a;
    } catch {
      return undefined;
    }
  };
  const work: (WorkRecord & { arm: Arm })[] = [];
  for (const w of store.listWork({ since })) {
    if (w.source === "history" || !w.label) continue;
    const arm = armOf(w.sessionId);
    if (arm) work.push({ ...w, arm });
  }
  const calls = store.listV3({ since }).filter((r) => r.source === "live" && r.arm);
  const stats = (arm: Arm): ArmStats => {
    const w = work.filter((x) => x.arm === arm);
    const c = calls.filter((r) => r.arm === arm);
    const sessions = new Set([...w.map((x) => x.sessionId), ...c.map((r) => r.sessionId ?? "")].filter(Boolean));
    return {
      sessions: sessions.size,
      turns: w.length,
      accepted: w.filter((x) => x.label === "accept").length,
      medianMinutes: median(c.flatMap((r) => (typeof r.features.minutes === "number" ? [r.features.minutes] : []))),
      asks: c.filter((r) => r.outcome === "ask" && !r.shadow).length,
      // Re-anchors and steers that reached the agent.
      drift: c.filter((r) => r.outcome === "steer" && !r.shadow).length,
      loops: c.filter((r) => r.outcome === "pre_review" && !r.shadow).length,
    };
  };
  const on = stats("on");
  const off = stats("off");
  const rate = (s: ArmStats): number | null => (s.turns ? s.accepted / s.turns : null);
  const acceptedOn = rate(on);
  const acceptedOff = rate(off);
  const enough = on.sessions >= NEEDED.sessions && off.sessions >= NEEDED.sessions && on.turns >= NEEDED.turns && off.turns >= NEEDED.turns;
  let diff: ExperimentResult["diff"] = null;
  if (acceptedOn !== null && acceptedOff !== null) {
    // Resample sessions: each session's turns count together. On turns carry (1 - rateOff), off turns carry -(...): the mean difference of means.
    const sessionsOf = (arm: Arm): Map<string, number[]> => {
      const m = new Map<string, number[]>();
      for (const w of work.filter((x) => x.arm === arm)) m.set(w.sessionId, [...(m.get(w.sessionId) ?? []), w.label === "accept" ? 1 : 0]);
      return m;
    };
    const onS = [...sessionsOf("on").values()];
    const offS = [...sessionsOf("off").values()];
    diff = bootstrapDiff(onS, offS);
  }
  const verdict: ExperimentResult["verdict"] = !enough || !diff ? "not_enough" : diff.low > 0 && diff.delta >= NEEDED.effect ? "helps" : diff.high < 0 ? "hurts" : "no_detectable_effect";
  return { state, on, off, diff, verdict, acceptedOn, acceptedOff, have: { on: on.sessions, off: off.sessions } };
}

/** Difference in the share accepted (on minus off), 95% interval from resampling sessions in each arm (4000 reps, seed 7). */
export function bootstrapDiff(onS: number[][], offS: number[][], reps = 4000, seed = 7): { delta: number; low: number; high: number } | null {
  if (!onS.length || !offS.length) return null;
  let a = seed >>> 0;
  const rnd = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const share = (ss: number[][]): number => {
    let n = 0;
    let k = 0;
    for (const s of ss) for (const v of s) (n++, (k += v));
    return k / n;
  };
  const draw = (ss: number[][]): number[][] => ss.map(() => ss[Math.floor(rnd() * ss.length)]!);
  const ds: number[] = [];
  for (let r = 0; r < reps; r++) ds.push(share(draw(onS)) - share(draw(offS)));
  ds.sort((x, y) => x - y);
  return { delta: share(onS) - share(offS), low: ds[Math.floor(reps * 0.025)]!, high: ds[Math.ceil(reps * 0.975) - 1]! };
}

/** The one line `personify status` leads with. */
export function headline(r: ExperimentResult): string {
  const pct = (x: number | null): string => (x === null ? "n/a" : `${Math.round(x * 100)}%`);
  if (r.verdict === "not_enough") {
    const k = Math.min(r.have.on, r.have.off);
    return `Not enough sessions yet (${k} of ${NEEDED.sessions} in each arm)`;
  }
  return `Accepted without changes: ${pct(r.acceptedOn)} with Personify vs ${pct(r.acceptedOff)} without (${r.have.on + r.have.off} sessions)`;
}

export function experimentLines(r: ExperimentResult): string[] {
  if (!r.state) return ["No experiment yet. Start one: personify dev experiment start [--by session|repo]"];
  const pct = (x: number | null): string => (x === null ? "n/a" : `${Math.round(x * 100)}%`);
  const row = (name: string, s: ArmStats, rate: number | null): string =>
    `  ${name.padEnd(4)} ${String(s.sessions).padStart(8)} ${String(s.turns).padStart(6)} ${pct(rate).padStart(9)} ${(s.medianMinutes === null ? "n/a" : s.medianMinutes.toFixed(1)).padStart(11)} ${String(s.asks).padStart(5)} ${String(s.drift).padStart(6)} ${String(s.loops).padStart(6)}`;
  const lines = [
    `Experiment ${r.state.running ? "running" : "stopped"} since ${r.state.startedAt.slice(0, 10)}, alternating by ${r.state.unit}.`,
    "",
    "  arm  sessions  turns  accepted  median min  asks  drift  loops",
    row("on", r.on, r.acceptedOn),
    row("off", r.off, r.acceptedOff),
    "",
  ];
  if (r.diff) lines.push(`  Difference accepted without changes, on minus off: ${Math.round(r.diff.delta * 100)} points (95% interval ${Math.round(r.diff.low * 100)} to ${Math.round(r.diff.high * 100)}).`);
  const verdict = {
    helps: "Personify helps (pre-registered rule met).",
    hurts: "Personify hurts: stop the experiment and look at `personify log`.",
    no_detectable_effect: "No detectable effect.",
    not_enough: `Not enough yet: needs ${NEEDED.sessions} sessions and ${NEEDED.turns} labelled turns in each arm.`,
  }[r.verdict];
  lines.push(`  ${verdict} Rule: V3-EXPERIMENT.md section 2.`);
  return lines;
}
