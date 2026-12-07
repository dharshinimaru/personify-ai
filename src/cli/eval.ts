/**
 * `personify eval [--limit N] [--dry-run] [--json <file>]`: Personify against "an agent with a memory
 * file", on your newest past decisions. Offline: both sides use the model on this machine. Reads your
 * history (included repos only) and changes nothing except the saved summary and the record of which
 * past changes you kept, both used by `status` and `report`. `--dry-run` saves nothing.
 */
import { existsSync, writeFileSync } from "node:fs";
import { openSnapshotStore, openStore } from "../daemon/store.js";
import { createLocalLlm, resolveLocalLlmConfig } from "../engine/localLlm.js";
import { OllamaScoringEngine, type ScoringEngine } from "../daemon/localScoring.js";
import type { LlmClient } from "../engine/llm.js";
import { extractDecisionsBySession } from "../ingest/decisions.js";
import { workFromHistory } from "../ingest/workLabels.js";
import type { SessionHistory } from "../ingest/episodes.js";
import { loadHistory, parseHistoryTurns } from "./history.js";
import { runEval } from "./evalCore.js";
import { EVAL_KEY, renderEval, type EvalSummary } from "./evalStats.js";
import { memoEngine } from "./replayCmd.js";
import { USER_ID } from "./init.js";
import type { CliEnv } from "./env.js";

export interface EvalDeps {
  llm?: LlmClient;
  scoring?: ScoringEngine;
  baseline?: LlmClient;
  baselineName?: string;
  personifyName?: string;
  now?: () => Date;
  log?: (line: string) => void;
}

const USAGE = "usage: personify eval [--limit N] [--dry-run] [--json <file>]";

/** Keeps the record of past turns that changed files, for the rework line. Live records are not touched. */
export function saveWorkHistory(store: ReturnType<typeof openStore>, history: SessionHistory[]): number {
  const records = workFromHistory(history);
  const live = new Set(store.listWork().filter((r) => !r.source).map((r) => r.sessionId));
  let n = 0;
  for (const r of records) {
    // A session already watched live has its own records: don't count its turns twice.
    if (live.has(r.sessionId)) continue;
    const prior = store.getWork(r.id);
    store.upsertWork({ ...r, ...(prior?.p !== undefined ? { p: prior.p, raw: prior.raw!, threshold: prior.threshold! } : {}) });
    n++;
  }
  return n;
}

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
  let summary: EvalSummary;
  try {
    const included = store.getSettings(USER_ID)?.includedRepos ?? [];
    history = await loadHistory(env, included);
    if (history.length === 0) return { code: 1, lines: ["No history to measure (no repos included at init)."] };
    const sessionOf = new Map<string, string>();
    for await (const turns of parseHistoryTurns(env, included)) {
      for (const s of extractDecisionsBySession(turns, { userId: "local" })) for (const d of s.decisions) sessionOf.set(d.id, s.sessionId);
    }
    let last = "";
    const kinds = await runEval({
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
      kinds,
    };
  } finally {
    store.close();
  }

  const lines = renderEval(summary);
  if (!args.includes("--dry-run")) {
    const real = openStore(env.dbPath);
    try {
      real.setKv(EVAL_KEY, JSON.stringify(summary));
      saveWorkHistory(real, history);
    } finally {
      real.close();
    }
    lines.push("", "  Saved. `personify status` and `personify report` show it.");
  }
  const json = value("--json");
  if (json) writeFileSync(json, `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
  return { code: 0, lines };
}
