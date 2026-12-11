/**
 * Per-session state for the consult layer: counters, noise control, and what is queued for the agent.
 * Kept in the store's kv so it survives a daemon restart. Never holds prompts or code.
 */
import type { GitSnapshot } from "../ingest/gitTurns.js";
import type { Forbidden } from "./explicit.js";
import type { Store } from "../daemon/store.js";
import type { RepoFacts } from "../persona/situation.js";
import type { Stage, TaskType } from "../persona/types.js";

export interface SessionState {
  /** Hook events seen. */
  events: number;
  /** Tool calls seen (pre_tool), routine ones included. */
  tools: number;
  /** Routine tools (reads, searches) that were only counted. */
  routine: number;
  /** Tool-call index of the last steer sent. */
  lastSteerAt: number;
  /** Hashes of steers already sent: never repeat one. */
  steered: string[];
  /** Tool-call index of the last goal re-inject. */
  lastReinject: number;
  /** Steers queued for an event that can carry them (Cursor pre-tool steers wait for the next post-tool). */
  queued: string[];
  /** Pre-review loops used this session. */
  loops: number;
  /** The session has been compacted: re-inject on the next chance. */
  compacted?: boolean;
  /** Questions batched up front (ask once). */
  asked?: boolean;
  /** The agent wrote a TODO/FIXME this turn. */
  todo?: boolean;
  startedAt?: string;
  /** Concerns the user explicitly allowed in this turn's prompt (flags only, never the text). */
  allowed?: string[];
  /** What that prompt ruled out, and which of those the agent has already been reminded of. */
  forbidden?: Forbidden[];
  reminded?: Forbidden[];
  /** The repo's uncommitted files at the user's last prompt (paths and stamps), to see what the turn changed. */
  git?: GitSnapshot;
  /** What the user said to do anyway: let through once in this turn. */
  override?: { context: string; stop: boolean };
  /** About the prompt being worked on, from local rules: never its words. */
  promptAt?: string;
  taskType?: TaskType;
  deadline?: boolean;
  stageSaid?: Stage;
  repoFacts?: RepoFacts;
  /** Repo-relative files edited in the session, and in this turn. */
  files?: string[];
  turnFiles?: string[];
  turnLines?: number;
  testsRan?: boolean;
  /** When the agent last stopped: the next message is timed from it. */
  stopAt?: string;
  /** The `experiment` arm this session was put in. */
  arm?: "on" | "off";
}

export const emptySession = (): SessionState => ({ events: 0, tools: 0, routine: 0, lastSteerAt: -100, steered: [], lastReinject: 0, queued: [], loops: 0 });

const key = (id: string): string => `v3:s:${id}`;

export function loadSession(store: Pick<Store, "getKv">, id: string): SessionState {
  try {
    const raw = store.getKv(key(id));
    return raw ? { ...emptySession(), ...(JSON.parse(raw) as Partial<SessionState>) } : emptySession();
  } catch {
    return emptySession();
  }
}

export function saveSession(store: Pick<Store, "setKv">, id: string, s: SessionState): void {
  try {
    store.setKv(key(id), JSON.stringify({ ...s, steered: s.steered.slice(-50), queued: s.queued.slice(-3) }));
  } catch {
    /* state is best-effort */
  }
}

/** At most one steer per STEER_GAP tool calls, unless it's a red line or confidence reaches STEER_BYPASS; never the same one twice. */
export const STEER_GAP = 5;
export const STEER_BYPASS = 0.95;

export function mayPlainSteer(s: SessionState, text: string, confidence: number, redLine: boolean): boolean {
  if (s.steered.includes(hash(text))) return false;
  if (redLine || confidence >= STEER_BYPASS) return true;
  return s.tools - s.lastSteerAt >= STEER_GAP;
}

export function noteSteer(s: SessionState, text: string): void {
  s.steered.push(hash(text));
  s.lastSteerAt = s.tools;
}

export function hash(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return String(h >>> 0);
}
