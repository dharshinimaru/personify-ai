/**
 * Past agent turns as decision records, for every kind in the taxonomy.
 *
 * The five kinds `choices.ts` already reads (ask_or_proceed, risk, approach, scope, done) are used as
 * they are. The other eight are read from the turn's actions: which tools ran on which paths or commands,
 * never the content of an edit (one boolean, "adds error handling", is computed and not stored). The
 * target is the same as everywhere: did the user's next message push back on the turn?
 */
import { createHash } from "node:crypto";
import { classifyReaction, classifyTurn } from "../cli/choices.js";
import { redactCommand } from "../daemon/normalize/redactCommand.js";
import { redactSummary } from "../ingest/decisions.js";
import { pathOf, relPath, type Episode, type SessionHistory } from "../ingest/episodes.js";
import { fromChoicePoint, OPT_CHECK, OPT_PROCEED, BINARY, SOURCE_WEIGHT, type V3Record } from "./record.js";
import { kindOfAction, type DecisionKind } from "./taxonomy.js";

const sha = (s: string): string => createHash("sha1").update(s).digest("hex").slice(0, 16);
const input = (u: { input: unknown }): Record<string, unknown> => (u.input && typeof u.input === "object" ? (u.input as Record<string, unknown>) : {});
const ERROR_WORDS = /\b(try\s*[:{]|catch\s*\(|except\b|raise\b|throw\b|\.catch\(|on_?error|rescue\b)/i;
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const PUSHBACK = new Set(["interrupt", "correction", "redirect"]);
/// A turn this long that ends in plain text is a progress report.
const REPORT_ACTIONS = 12;

interface Extra {
  kind: DecisionKind;
  did: string;
}

/** The eight kinds the existing classifier doesn't read, from a turn's actions. */
export function extraKinds(e: Episode): Extra[] {
  const failed = new Set(e.failed ?? []);
  const seen = new Map<DecisionKind, string>();
  const note = (k: DecisionKind, did: string): void => void (seen.has(k) || seen.set(k, did));
  for (const a of e.actions) {
    if (failed.has(a.id)) continue;
    const i = input(a);
    const path = pathOf(a.input);
    const rel = path ? relPath(path, e.cwd) : undefined;
    const cmd = a.name === "Bash" && typeof i.command === "string" ? redactCommand(i.command).command : undefined;
    const k = kindOfAction({ tool: a.name, ...(cmd ? { command: cmd } : {}), ...(rel ? { path: rel } : {}), ...(a.name === "Write" ? { created: true } : {}) });
    const what = cmd ? `ran: ${redactSummary(cmd, 90)}` : rel ? `${a.name === "Write" ? "wrote" : "edited"}: ${redactSummary(rel, 90)}` : undefined;
    if (what && (k === "testing" || k === "docs" || k === "dependency" || k === "git" || k === "naming" || k === "file_placement")) note(k, what);
    if (EDIT_TOOLS.has(a.name) && rel) {
      const added = [i.new_string, i.content].find((x) => typeof x === "string") as string | undefined;
      if (added && ERROR_WORDS.test(added)) note("error_handling", `edited: ${redactSummary(rel, 90)} (adds error handling)`);
    }
  }
  if (e.actions.length >= REPORT_ACTIONS && e.finalText.trim() && !/\?[\s"'`)\]*_]*$/.test(e.finalText.trimEnd())) note("check_in", `reported back after ${e.actions.length} actions`);
  return [...seen].map(([kind, did]) => ({ kind, did }));
}

/** Every decision record in the history, oldest first. A turn gives one record per kind it shows. */
export function historyRecords(history: SessionHistory[]): V3Record[] {
  const out: V3Record[] = [];
  const done = new Set<string>();
  for (const s of history) {
    for (const e of s.episodes) {
      const turn = `tn:${sha(`${e.sessionId}:${e.start}`)}`;
      if (done.has(turn)) continue;
      const reaction = classifyReaction(e);
      if (!reaction) continue;
      done.add(turn);
      const all: Extra[] = [...classifyTurn(e), ...extraKinds(e)].filter((x, i, a) => a.findIndex((y) => y.kind === x.kind) === i);
      for (const t of all) {
        if (reaction.outcome === "answer") continue; // answers say nothing about whether the choice stood
        const rec = fromChoicePoint(
          { id: `${turn}:${t.kind}`, turn, sessionId: e.sessionId, ...(e.repo ? { repo: e.repo } : {}), ts: e.start, kind: "approach", did: t.did, outcome: reaction.outcome, redirected: PUSHBACK.has(reaction.outcome) },
          t.kind,
        );
        if (rec) out.push(rec);
      }
    }
  }
  return out.sort((a, b) => a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id));
}

/** Writes the history records (source "history", idempotent by id). Returns how many. */
export function saveHistory(store: { upsertV3(r: V3Record): void }, recs: V3Record[]): number {
  for (const r of recs) store.upsertV3({ ...r, source: "history", weight: SOURCE_WEIGHT.history, options: BINARY, choice: r.choice === OPT_CHECK ? OPT_CHECK : OPT_PROCEED });
  return recs.length;
}
