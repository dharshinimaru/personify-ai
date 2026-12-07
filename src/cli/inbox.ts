/** `personify inbox`: decisions made for you, escalations waiting, drift caught. Read-only. */
import { existsSync } from "node:fs";
import { openStore } from "../daemon/store.js";
import type { Decision } from "../shared/schema.js";
import type { CliEnv } from "./env.js";
import { allStatuses, isUserDecision, modeOf, readRecords, readyLine, type PermissionRecord } from "../daemon/autoAnswer.js";

const LIMIT = 10;
const short = (s: string | undefined, n = 70): string => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length <= n ? t : t.slice(0, n - 1) + "…";
};
const when = (iso: string): string => iso.slice(0, 16).replace("T", " ");
const newestFirst = <T extends { timestamp: string }>(xs: T[]): T[] => [...xs].sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));

/** "<what the agent wanted> → guessed: yes (92%) → you: yes → ✓". Null when the record has no description. */
export function shadowLine(r: PermissionRecord): string | null {
  const what = short(r.what);
  if (!what) return null;
  const yes = r.p >= r.threshold;
  const confidence = Math.round((yes ? r.p : 1 - r.p) * 100);
  const you = r.outcome === "accepted";
  return `${when(r.ts)}  ${what} → guessed: ${yes ? "yes" : "no"} (${confidence}%) → you: ${you ? "yes" : "no"} → ${yes === you ? "✓" : "✗"}`;
}

function section(title: string, items: string[], total: number): string[] {
  const out = [`  ${title} (${total})`];
  if (items.length === 0) out.push("    Nothing yet.");
  for (const i of items) out.push(`    ${i}`);
  if (total > items.length) out.push(`    ...and ${total - items.length} more`);
  return out;
}

export function inboxLines(env: CliEnv): string[] {
  const lines = ["personify inbox", ""];
  if (!existsSync(env.dbPath)) return [...lines, "  Nothing here yet. Run `personify init`."];
  const store = openStore(env.dbPath);
  try {
    const all = store.listDecisions();
    const auto = newestFirst(all.filter((d) => d.chosenBy === "model_auto"));
    const waiting: Decision[] = newestFirst(all.filter((d) => d.source === "live" && d.chosen === undefined && d.chosenBy !== "model_auto" && d.chosenBy !== "model_shadow"));
    const drift = newestFirst(store.listDriftEvents());

    const fmt = (d: Decision): string => `${when(d.timestamp)}  ${d.type.replace(/_/g, " ")}: ${short(d.chosen ?? d.prediction?.choice ?? d.proposed)}`;
    const records = readRecords(env.personifyDir);
    // Shadow prompts you answered in an interactive mode, newest first; records with no description are hidden.
    const shadow = records
      .filter((r) => !r.live && !r.auto && r.source !== "replay" && isUserDecision(r))
      .sort((a, b) => (a.ts < b.ts ? 1 : -1))
      .map(shadowLine)
      .filter((l): l is string => l !== null);
    lines.push(...section("Waiting for you", waiting.slice(0, LIMIT).map((d) => `${when(d.timestamp)}  ${d.type.replace(/_/g, " ")}: ${short(d.proposed)}`), waiting.length));
    lines.push("", ...section("Answered for you", auto.slice(0, LIMIT).map(fmt), auto.length));
    lines.push("", ...section("Would have answered (shadow mode, nothing was done)", shadow.slice(0, LIMIT), shadow.length));
    const autoAnswered = records.filter((r) => r.auto);
    const undone = autoAnswered.filter((r) => r.outcome !== "accepted").length;
    lines.push("", `  Permission prompts answered for you: ${autoAnswered.length}${autoAnswered.length ? ` (${undone} stopped or corrected by you)` : ""}`);
    const ready = allStatuses(records).filter((s) => s.ready && modeOf(store, s.type) !== "auto");
    if (ready.length) lines.push("", ...section("Ready to answer for you", ready.map(readyLine), ready.length));
    lines.push("", ...section("Drift caught", drift.slice(0, LIMIT).map((e) => `${when(e.timestamp)}  ${e.action}: ${short(e.summary)}${e.userVerdict ? ` [${e.userVerdict.replace("_", " ")}]` : ""}`), drift.length));
  } finally {
    store.close();
  }
  return lines;
}
