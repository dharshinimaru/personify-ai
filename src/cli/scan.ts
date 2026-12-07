/**
 * Step 3: scan history through the privacy pipeline → Decisions → Rules.
 *
 * Gates, in order, for every transcript:
 *   1. repo must be in includedRepos (opt-in; empty list ingests nothing)
 *   2. .intentignore must load cleanly (fails closed)
 *   3. audit.logFileRead() runs BEFORE the read and throws for forbidden paths
 * Output is Decision records (already redacted by the extractor, then scrubbed again here)
 * and Rules. Raw transcript text is parsed in memory and dropped; only the Decision-level
 * fields are ever passed to the model, and each model call is audit-logged (size + hash).
 */
import { basename } from "node:path";
import { parseTranscriptFile } from "../ingest/claudeTranscripts.js";
import { extractDecisionsBySession } from "../ingest/decisions.js";
import { loadIntentIgnore, shouldIngest, type IntentIgnore } from "../ingest/privacy/ignore.js";
import type { AuditLog } from "../ingest/privacy/audit.js";
import { redactText } from "../ingest/privacy/redact.js";
import { extractRules, finalizeRules, rewriteRules } from "../engine/rules.js";
import type { LlmClient } from "../engine/llm.js";
import type { Decision, Rule } from "../shared/schema.js";
import type { Store } from "../daemon/store.js";
import type { Detection } from "./detect.js";
import type { CliEnv } from "./env.js";

export interface ScanResult {
  decisions: Decision[];
  rules: Rule[];
  stats: {
    transcriptsRead: number;
    transcriptsSkipped: number;
    sessionsWithDecisions: number;
    reposScanned: number;
  };
  /** Why no rules were produced, when decisions were found but rules weren't. */
  rulesSkippedReason?: "no_llm" | "no_decisions";
}

export function auditedLlm(inner: LlmClient, audit: AuditLog): LlmClient {
  return {
    complete(args) {
      audit.logModelCall({ model: inner.name ?? args.model, purpose: "extract rules from redacted decisions", payload: `${args.system}\n${args.user}` });
      return inner.complete(args);
    },
  };
}

const scrubStr = (s: string | undefined): string | undefined => (s === undefined ? s : redactText(s));

/** Last-line defence: re-redact every free-text field before a Decision leaves the pipeline. */
export function scrubDecision(d: Decision): Decision {
  const proposed = scrubStr(d.proposed);
  const chosen = scrubStr(d.chosen);
  const { proposed: _p, chosen: _c, ...rest } = d;
  return {
    ...rest,
    options: d.options.map((o) => redactText(o)),
    ...(proposed !== undefined ? { proposed } : {}),
    ...(chosen !== undefined ? { chosen } : {}),
  };
}

export interface ScanOptions {
  env: CliEnv;
  audit: AuditLog;
  detection: Detection;
  includedRepos: string[];
  llm?: LlmClient;
  onProgress?: (done: number, total: number) => void;
}

export async function scan(opts: ScanOptions): Promise<ScanResult> {
  const { env, audit, detection, includedRepos } = opts;
  const ignoreByRoot = new Map<string, IntentIgnore>();
  const eligible = detection.transcripts.filter((t) => {
    if (!t.root) return false;
    let ig = ignoreByRoot.get(t.root);
    if (!ig) {
      ig = loadIntentIgnore(t.root, { globalPath: env.intentIgnorePath });
      ignoreByRoot.set(t.root, ig);
    }
    return shouldIngest({ repoRoot: t.root, repoName: basename(t.root), includedRepos }, ig);
  });

  const decisions: Decision[] = [];
  let read = 0;
  let sessions = 0;
  for (const [i, t] of eligible.entries()) {
    opts.onProgress?.(i, eligible.length);
    try {
      audit.logFileRead(t.file, "scan: extract decisions from transcript");
    } catch {
      continue; // forbidden path: never read
    }
    const turns = await parseTranscriptFile(t.file);
    read++;
    for (const s of extractDecisionsBySession(turns, { userId: "local" })) {
      sessions++;
      for (const d of s.decisions) decisions.push(scrubDecision(d));
    }
  }
  opts.onProgress?.(eligible.length, eligible.length);

  const stats = {
    transcriptsRead: read,
    transcriptsSkipped: detection.transcripts.length - read,
    sessionsWithDecisions: sessions,
    reposScanned: new Set(eligible.map((t) => t.root)).size,
  };
  if (decisions.length === 0) return { decisions, rules: [], stats, rulesSkippedReason: "no_decisions" };
  if (!opts.llm) return { decisions, rules: finalizeRules(rewriteRules(decisions)), stats, rulesSkippedReason: "no_llm" };
  const rules = finalizeRules(await extractRules(decisions, auditedLlm(opts.llm, audit), { scannedRepos: includedRepos.map((r) => basename(r)) }));
  return { decisions, rules, stats };
}

/** Persist what was learned. Decision records and Rules only. */
export function persistLearned(store: Store, decisions: Decision[], rules: Rule[]): void {
  for (const d of decisions) store.upsertDecision(d);
  for (const r of rules) store.upsertRule(r);
}

export function renderScan(r: ScanResult): string[] {
  const lines = [
    `  Read ${r.stats.transcriptsRead} transcript(s) from ${r.stats.reposScanned} repo(s); skipped ${r.stats.transcriptsSkipped} (not included, ignored, or outside a repo).`,
    `  Found ${r.decisions.length} decision${r.decisions.length === 1 ? "" : "s"} across ${r.stats.sessionsWithDecisions} session(s); learned ${r.rules.length} rule${r.rules.length === 1 ? "" : "s"}.`,
  ];
  if (r.rulesSkippedReason === "no_llm") {
    lines.push("  No local model was ready, so no rules were learned. Nothing was sent anywhere.");
    lines.push("  Run `personify model` to set one up, then `personify init` again to learn rules from these decisions.");
  } else if (r.rulesSkippedReason === "no_decisions") {
    lines.push("  No decisions found in the included repos yet. Personify will still connect and learn as you work.");
  }
  return lines;
}
