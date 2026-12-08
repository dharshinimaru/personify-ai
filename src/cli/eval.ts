/**
 * `personify eval [--limit N] [--dry-run] [--json <file>]`: Personify against "an agent with a memory
 * file", on your newest past decisions. Offline: both sides use the model on this machine. Reads your
 * history (included repos only) and changes nothing except the saved summary and the records of which
 * past changes you kept and how often you pushed back on each kind of agent choice, both used by `status` and `report`. `--dry-run` saves nothing.
 */
import { existsSync, writeFileSync } from "node:fs";
import { openSnapshotStore, openStore } from "../daemon/store.js";
import { createLocalLlm, resolveLocalLlmConfig } from "../engine/localLlm.js";
import { OllamaScoringEngine, type ScoringEngine } from "../daemon/localScoring.js";
import type { LlmClient } from "../engine/llm.js";
import { extractDecisionsBySession } from "../ingest/decisions.js";
import { saveWorkHistory } from "./workHistory.js";
import { aggregateChoices, CHOICE_RECORD_KEY } from "../engine/behaviour/choice.js";
import { choicePoints } from "./choices.js";
import type { SessionHistory } from "../ingest/episodes.js";
import { loadHistory, parseHistoryTurns } from "./history.js";
import { runEval } from "./evalCore.js";
import { EVAL_KEY, renderEval, type EvalSummary } from "./evalStats.js";
import { memoEngine } from "./replayCmd.js";
import { USER_ID } from "./init.js";
import type { CliEnv } from "./env.js";
import { evalKinds, renderKindTable, type KindEval } from "../v3/evalKinds.js";
import { historyRecords } from "../v3/history.js";
import { estimateLines, seedV3 } from "../v3/seed.js";
import { loadRecords } from "../v3/record.js";
import { localP } from "../v3/local.js";
import { selectActiveRules } from "../engine/doneCheck.js";

export const KIND_EVAL_KEY = "v3_kind_eval";

export interface EvalDeps {
  llm?: LlmClient;
  scoring?: ScoringEngine;
  baseline?: LlmClient;
  baselineName?: string;
  personifyName?: string;
  now?: () => Date;
  log?: (line: string) => void;
}

const USAGE = "usage: personify dev eval [--limit N] [--dry-run] [--json <file>] [--kinds] [--model]";

export async function evalCommand(args: string[], env: CliEnv, deps: EvalDeps = {}): Promise<{ code: number; lines: string[] }> {
  const value = (flag: string): string | undefined => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const limit = args.includes("--limit") ? Number(value("--limit")) : undefined;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) return { code: 1, lines: [USAGE] };
  if (!existsSync(env.dbPath)) return { code: 1, lines: ["Nothing learned yet. Run `personify init` first."] };
  const cfg = resolveLocalLlmConfig({ dir: env.personifyDir });
  const llm = deps.llm ?? createLocalLlm(cfg);
  const scoring = memoEngine(deps.scoring ?? new OllamaScoringEngine(llm));
  const baseline = deps.baseline ?? llm;
  const log = deps.log ?? ((m: string) => void process.stderr.write(`${m}\n`));

  const store = openSnapshotStore(env.dbPath);
  let history: SessionHistory[];
  let summary: EvalSummary | undefined;
  let kinds: KindEval | undefined;
  const kindsOnly = args.includes("--kinds");
  try {
    const included = store.getSettings(USER_ID)?.includedRepos ?? [];
    history = await loadHistory(env, included);
    if (history.length === 0) return { code: 1, lines: ["No history to measure (no repos included at init)."] };
    const sessionOf = new Map<string, string>();
    for await (const turns of parseHistoryTurns(env, included)) {
      for (const s of extractDecisionsBySession(turns, { userId: "local" })) for (const d of s.decisions) sessionOf.set(d.id, s.sessionId);
    }
    let last = "";
    if (!kindsOnly) {
    const out = await runEval({
      store, history, sessionOf, llm, scoring, baseline, dir: env.personifyDir,
      ...(limit ? { limit } : {}),
      onProgress: (kind, i, n) => {
        const step = `${kind} ${Math.floor((i / Math.max(1, n)) * 4) * 25}%`;
        if (step !== last) log((last = step));
      },
    });
    summary = {
      ranAt: (deps.now ?? (() => new Date()))().toISOString(),
      personifyModel: deps.personifyName ?? cfg.model,
      baselineModel: deps.baselineName ?? cfg.model,
      kinds: out.kinds,
      ...(out.quizBlock ? { quizBlock: out.quizBlock } : {}),
    };
    }
    // The per-kind table: history records plus everything labelled in the store.
    const seen = new Set<string>();
    // Past file-changing turns are already in historyRecords: leave out their work-log twins, seeded or not.
    const stored = loadRecords(store).filter((r) => !(r.id.startsWith("w:") && r.source === "history"));
    const recs = [...historyRecords(history), ...stored].filter((r) => !seen.has(r.id) && seen.add(r.id));
    const rules = selectActiveRules(store.listRules({ activeOnly: true }), undefined, 8);
    kinds = await evalKinds(recs, {
      ...(args.includes("--model") ? { local: (r) => localP(scoring, { kind: r.kind, ...(r.repo ? { repo: r.repo } : {}), context: r.context }, rules), modelCap: 60, onProgress: (i, n) => { if (i % 50 === 0) log(`model ${i}/${n}`); } } : {}),
    });
  } finally {
    store.close();
  }

  const lines = summary ? renderEval(summary) : [];
  if (kinds) lines.push("", ...renderKindTable(kinds));
  // Written first: a run takes a while, and saving can fail (a read-only database, a full disk).
  const json = value("--json");
  if (json) writeFileSync(json, `${JSON.stringify({ ...(summary ?? {}), ...(kinds ? { kindTable: kinds } : {}) }, null, 2)}\n`, { mode: 0o600 });
  if (!args.includes("--dry-run")) {
    try {
      const real = openStore(env.dbPath);
      try {
        if (summary) {
          real.setKv(EVAL_KEY, JSON.stringify(summary));
          saveWorkHistory(real, history);
          real.setKv(CHOICE_RECORD_KEY, JSON.stringify(aggregateChoices(choicePoints(history))));
        }
        if (kinds) real.setKv(KIND_EVAL_KEY, JSON.stringify(kinds));
        if (kinds) real.setKv("v3_blend", String(kinds.blend));
        const seeded = seedV3(real, history);
        lines.push("", ...estimateLines(seeded.estimate));
      } finally {
        real.close();
      }
      lines.push("", "  Saved. `personify status` and `personify report` show it.");
    } catch {
      lines.push("", "  Couldn't save it (is the database writable?), so `status` won't show it.");
    }
  }
  return { code: 0, lines };
}
