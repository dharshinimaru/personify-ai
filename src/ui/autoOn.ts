/**
 * Turning kinds on without being asked.
 *
 *   Ready        switched on at once, and you're told (unless `settings auto-on off`)
 *   from day 3   a kind still Learning is switched to "suggests only" if it is good enough, or you are
 *                asked for the examples it lacks
 *
 * Never for risky actions, never over your `off`, never for a kind your red lines cover.
 */
import type { Store } from "../daemon/store.js";
import { parseBehaviourKey } from "../engine/behaviour/keys.js";
import { WORK_KEY } from "../engine/behaviour/work.js";
import { autoOnEnabled, DAY3, type Day3, initAt, INIT_AT, REPAUSE_MS, setSuggest, setUserOff, suggestFlag, userOff } from "../v3/autonomy.js";
import { kindOf } from "../v3/taxonomy.js";
import { kindRows, type Part, type Row } from "./kinds.js";
import { teachableCount } from "../v3/teach.js";
import { clearPaused, markPaused, pausedNote } from "./paused.js";
import { UI, uiOfCategory, uiOfKind, type UiKind } from "./words.js";

const LAST_LOOK = "ui:day3-last";
const NEWS = "ui:news";
const NEWS_MS = 24 * 3_600_000;
const teachKey = (ui: UiKind): string => `ui:teach-told:${ui}`;

/** Red lines that cover a whole kind. */
const RED_LINE_KIND: Partial<Record<string, UiKind>> = { add_dependency: "dependencies" };

/** Kinds that are never turned on by themselves. */
export function excluded(store: Pick<Store, "getKv" | "getSettings">, ui: UiKind): boolean {
  if (ui === "risk" || userOff(store, ui)) return true;
  return (store.getSettings()?.redLines ?? []).some((l) => l.kind === "action" && RED_LINE_KIND[l.action] === ui);
}

/** The kind a stored mode belongs to. */
export function uiOfMode(name: string): UiKind | undefined {
  if (name === WORK_KEY) return "scope";
  const behaviour = parseBehaviourKey(name);
  if (behaviour) return behaviour.behaviour === "done" ? "done" : uiOfCategory(behaviour.category);
  if (name.startsWith("permission")) return "prompts";
  const kind = kindOf(name.replace(/^(?:v3|kind):/, ""));
  return kind ? uiOfKind(kind) : undefined;
}

/**
 * The first time: note when it started, so day 3 can be counted. On an install from before this, anything
 * you had switched back off stays off.
 */
export function ensureInstalled(store: Store, now: Date = new Date()): void {
  if (initAt(store) !== undefined) return;
  store.setKv(INIT_AT, now.toISOString());
  for (const m of store.listBehaviourModes()) {
    const ui = m.mode === "shadow" ? uiOfMode(m.name) : undefined;
    if (ui && !pausedNote(store, ui)) setUserOff(store, ui, true);
  }
}

export interface News {
  type: "on" | "suggest" | "teach";
  ui: UiKind;
  text: string;
}

const ARE: ReadonlySet<UiKind> = new Set(["prompts", "tests", "docs", "dependencies", "checkins"]);
export const isAre = (ui: UiKind): string => (ARE.has(ui) ? "are" : "is");

const offHint = (ui: UiKind): string => `Turn off: personify off ${UI[ui].names[0]}`;
const score = (right: number, acted: number): string => (acted ? `right ${right} of ${acted}` : "proven");

export const onText = (ui: UiKind, right: number, acted: number): string => `${UI[ui].label} ${isAre(ui)} on: ${score(right, acted)}. ${offHint(ui)}`;
export const suggestText = (ui: UiKind, right: number, acted: number): string => `${UI[ui].label} ${isAre(ui)} on (suggests only): ${score(right, acted)}. ${offHint(ui)}`;
export const verySureText = (right: number, acted: number): string => `Permission prompts are on, only when very sure: ${score(right, acted)}. ${offHint("prompts")}`;
export const teachText = (ui: UiKind, need: number): string =>
  `${UI[ui].label} ${ARE.has(ui) ? "need" : "needs"} ${need} more example${need === 1 ? "" : "s"} to start helping. 2 minutes: personify review --teach ${UI[ui].names[0]}`;

/** Good enough to suggest? */
export function meets(p: Part, d: Day3 = DAY3): boolean {
  const s = p.suggest;
  return !!s && s.checked >= d.minChecked && s.acted >= d.minActed && s.right / s.acted >= d.minPrecision && s.misses === 0;
}

/** The part with the most checked examples. */
const furthest = (row: Row): Part | undefined => row.parts.filter((p) => p.suggest).sort((a, b) => b.suggest!.checked - a.suggest!.checked)[0];

/** Why a kind with enough examples still isn't suggesting. */
export function stuckLine(row: Row, d: Day3 = DAY3): string | undefined {
  if (row.state !== "Learning" || row.locked) return undefined;
  const p = furthest(row);
  const s = p?.suggest;
  if (!p || !s || s.checked < d.minChecked || row.parts.some((x) => meets(x, d))) return undefined;
  if (s.acted < d.minActed) return `${row.label}: ${s.checked} checked, rarely sure: not suggesting yet.`;
  if (s.right / s.acted < d.minPrecision) return `${row.label}: right ${s.right} of ${s.acted}, not good enough to suggest yet.`;
  return `${row.label}: right ${s.right} of ${s.acted}, but missed one lately: not suggesting yet.`;
}

export interface TurnOnOptions {
  /** Look at this kind now, whatever the day (after `review --teach`). */
  only?: UiKind;
  thresholds?: Day3;
}

const pausedLately = (store: Pick<Store, "getKv">, ui: UiKind, now: Date): boolean => {
  const note = pausedNote(store, ui);
  return !!note && now.getTime() - Date.parse(note.at) < REPAUSE_MS;
};

/** Switches on whatever has earned it. Returns what to tell the user. Records it for the home screen. */
export function autoTurnOn(store: Store, dir: string, now: Date = new Date(), opts: TurnOnOptions = {}): News[] {
  if (!autoOnEnabled(store)) return [];
  const d = opts.thresholds ?? DAY3;
  const news: News[] = [];
  let rows = kindRows(store, dir);

  for (const row of rows) {
    for (const p of row.parts) {
      // Proven properly now: the "very sure only" limit goes.
      if (p.ready && p.verySure?.on) p.verySure.limit(false);
      // Suggesting, and no longer good enough.
      if (!p.suggesting || !p.suggest) continue;
      const { acted, right, misses } = p.suggest;
      if ((acted >= d.minActed && right / acted < d.minPrecision) || misses >= d.pauseMisses) {
        setSuggest(store, p.key, false);
        markPaused(store, row.ui, "it was right less often than it needs to be", now);
      }
    }
  }

  let changed = false;
  for (const row of rows) {
    if (excluded(store, row.ui) || pausedLately(store, row.ui, now)) continue;
    const ready = row.parts.filter((p) => p.ready && !p.on);
    if (!ready.length) continue;
    for (const p of ready) p.set("auto");
    for (const p of row.parts) if (suggestFlag(store, p.key)) setSuggest(store, p.key, false);
    clearPaused(store, row.ui);
    const best = [...ready].sort((a, b) => b.acted - a.acted)[0]!;
    news.push({ type: "on", ui: row.ui, text: onText(row.ui, best.right, best.acted) });
    changed = true;
  }
  if (changed || news.length) rows = kindRows(store, dir);

  const t0 = initAt(store);
  const last = Date.parse(store.getKv(LAST_LOOK) ?? "");
  const due = t0 !== undefined && now.getTime() - t0 >= d.startMs && (!Number.isFinite(last) || now.getTime() - last >= d.repeatMs);
  if (due && !opts.only) store.setKv(LAST_LOOK, now.toISOString());
  if (due || opts.only) {
    const wanting: { ui: UiKind; need: number }[] = [];
    for (const row of rows) {
      if (opts.only ? row.ui !== opts.only : false) continue;
      if (excluded(store, row.ui) || row.locked || pausedLately(store, row.ui, now)) continue;
      if (row.state !== "Learning" && row.state !== "Paused") continue;

      const sure = row.parts.filter((p) => p.verySure?.ready && !p.on);
      if (sure.length) {
        for (const p of sure) {
          p.verySure!.set();
          p.verySure!.limit(true);
        }
        clearPaused(store, row.ui);
        news.push({ type: "on", ui: row.ui, text: verySureText(sure[0]!.right, sure[0]!.acted) });
        continue;
      }
      const good = row.parts.filter((p) => meets(p, d));
      if (good.length) {
        for (const p of good) setSuggest(store, p.key, true);
        clearPaused(store, row.ui);
        const best = good.sort((a, b) => b.suggest!.acted - a.suggest!.acted)[0]!;
        news.push({ type: "suggest", ui: row.ui, text: suggestText(row.ui, best.suggest!.right, best.suggest!.acted) });
        continue;
      }
      // Teaching adds to the kind's own examples, so that is what is counted down.
      const own = row.parts.find((p) => p.key === `v3:${UI[row.ui].kind}` && p.suggest);
      const most = furthest(row)?.suggest?.checked ?? 0;
      if (!opts.only && row.state === "Learning" && own && most < d.minChecked && !store.getKv(teachKey(row.ui))) wanting.push({ ui: row.ui, need: d.minChecked - own.suggest!.checked });
    }
    // One ask per look, for the kind closest to starting, and only if your history has the cards for it.
    const ask = wanting.sort((a, b) => a.need - b.need).find((w) => teachableCount(store, UI[w.ui].kind) >= w.need);
    if (ask) {
      store.setKv(teachKey(ask.ui), now.toISOString());
      news.push({ type: "teach", ui: ask.ui, text: teachText(ask.ui, ask.need) });
    }
  }

  remember(store, news, now);
  return news;
}

// ─── the home screen's "new" lines ──────────────────────────────────────

interface Stored {
  at: string;
  text: string;
}

const stored = (store: Pick<Store, "getKv">): Stored[] => {
  try {
    const v = JSON.parse(store.getKv(NEWS) ?? "[]") as unknown;
    return Array.isArray(v) ? (v as Stored[]) : [];
  } catch {
    return [];
  }
};

function remember(store: Store, news: News[], now: Date): void {
  const turned = news.filter((n) => n.type !== "teach");
  if (turned.length) store.setKv(NEWS, JSON.stringify([...stored(store), ...turned.map((n) => ({ at: now.toISOString(), text: n.text }))].slice(-10)));
}

/** What was switched on in the last 24 hours, newest first. */
export const recentNews = (store: Pick<Store, "getKv">, now: Date): string[] =>
  stored(store)
    .filter((n) => now.getTime() - Date.parse(n.at) < NEWS_MS)
    .reverse()
    .map((n) => n.text);
