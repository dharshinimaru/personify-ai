/** "While you were away": what was decided as you, what needs you, and what was caught. Read-only. */
import type { Store } from "./store.js";
import { readRecords, type PermissionRecord } from "./autoAnswer.js";

export interface AwaySummary {
  from: string;
  to: string;
  decided: string[];
  needs: string[];
  caught: string[];
}

const when = (iso: string): string => iso.slice(11, 16);

/** How many times you had said yes to this exact action before `ts`. */
function timesBefore(store: Store, records: PermissionRecord[], what: string, ts: string): number {
  const past = store.listDecisions().filter((d) => d.proposed === what && d.chosen === "accept" && d.chosenBy !== "model_auto" && d.chosenBy !== "model_shadow" && d.timestamp < ts).length;
  const live = records.filter((r) => r.what === what && r.outcome === "accepted" && !r.auto && r.source !== "replay" && r.ts < ts).length;
  return past + live;
}

export function awaySummary(store: Store, dir: string | null, from: string, to: string): AwaySummary {
  const within = (ts: string): boolean => ts >= from && ts <= to;
  const acted = store.listBehaviour({ since: from }).filter((r) => r.auto && within(r.ts));
  const records = dir ? readRecords(dir) : [];
  const reversed = (outcome: string): string => (outcome === "undone" || outcome === "rejected" ? " (you reversed this)" : "");

  const sentWork = store.listWork({ since: from }).filter((r) => r.auto && within(r.ts));

  const decided: string[] = [];
  for (const r of acted.filter((x) => x.behaviour === "question")) {
    decided.push(`${when(r.ts)}  Answered "${r.question ?? "a question"}": ${r.choice ?? "?"}${r.evidence ? ` (${r.evidence})` : ""}${reversed(r.outcome)}`);
  }
  for (const r of records.filter((x) => x.auto && within(x.ts))) {
    const what = r.what || r.tool;
    const n = timesBefore(store, records, what, r.ts);
    const evidence = n > 0 ? `yes, like ${n} time${n === 1 ? "" : "s"} before` : `${Math.round(r.p * 100)}% sure you would`;
    decided.push(`${when(r.ts)}  Approved ${what} (${evidence})${reversed(r.outcome)}`);
  }
  decided.sort();

  // Held items stay here until you clear them, however old.
  const needs = store
    .listInbox({ status: "open" })
    .filter((r) => r.kind === "held" || within(r.createdAt))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((r) => `${when(r.createdAt)}  ${r.kind === "held" ? "Held: " : ""}${r.what ? `${r.what} — ` : ""}${r.question}${r.repo ? ` (${r.repo})` : ""}`);

  const caught = acted
    .filter((r) => r.behaviour !== "question")
    .map((r) => `${when(r.ts)}  ${r.behaviour === "done" ? "Said done too early" : `Stopped ${r.what ?? "a change"}`}: ${r.reason ?? ""}${reversed(r.outcome)}`)
    .concat(sentWork.map((r) => `${when(r.ts)}  Sent a change back (${r.summary}): ${r.reason ?? ""}${r.reversed ? " (you reversed this)" : ""}`));

  return { from, to, decided, needs, caught };
}

export const isEmpty = (s: AwaySummary): boolean => s.decided.length + s.needs.length + s.caught.length === 0;

export function renderAway(s: AwaySummary, limit = 20): string[] {
  const section = (title: string, items: string[]): string[] => [
    `  ${title} (${items.length})`,
    ...(items.length ? items.slice(-limit).map((i) => `    ${i}`) : ["    Nothing."]),
    ...(items.length > limit ? [`    ...and ${items.length - limit} earlier`] : []),
  ];
  return [...section("Decided as you", s.decided), ...section("Needs you", s.needs), ...section("Caught", s.caught)];
}

export const oneLine = (s: AwaySummary): string => `${s.decided.length} decided as you, ${s.needs.length} need you, ${s.caught.length} caught.`;
