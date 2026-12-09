/**
 * Reads the Claude Code history the user consented to at init (included repos, minus .intentignore),
 * with the same gates as the scan. Every read is written to the audit log, except when
 * PERSONIFY_NO_AUDIT_WRITE=1 (a strictly read-only run).
 */
import { readFile } from "node:fs/promises";
import { parseTranscriptText, type ParsedTurn } from "../ingest/claudeTranscripts.js";
import { basename } from "node:path";
import { sessionsFromTranscript, type SessionHistory } from "../ingest/episodes.js";
import { addGitChanges } from "../ingest/gitTurns.js";
import { createAuditLog } from "../ingest/privacy/audit.js";
import { isForbiddenPath } from "../ingest/privacy/forbidden.js";
import { loadIntentIgnore, shouldIngest, type IntentIgnore } from "../ingest/privacy/ignore.js";
import { detect } from "./detect.js";
import type { CliEnv } from "./env.js";

/** The text of every consented transcript, one file at a time. */
async function* transcriptTexts(env: CliEnv, includedRepos: string[]): AsyncGenerator<string> {
  if (includedRepos.length === 0) return;
  const detection = await detect(env);
  const audit = process.env.PERSONIFY_NO_AUDIT_WRITE === "1" ? null : createAuditLog({ path: env.auditPath });
  const ignores = new Map<string, IntentIgnore>();
  for (const t of detection.transcripts) {
    if (!t.root) continue;
    let ig = ignores.get(t.root);
    if (!ig) ignores.set(t.root, (ig = loadIntentIgnore(t.root, { globalPath: env.intentIgnorePath })));
    if (!shouldIngest({ repoRoot: t.root, repoName: basename(t.root), includedRepos }, ig)) continue;
    try {
      if (audit) audit.logFileRead(t.file, "history: measure and replay past turns");
      else if (isForbiddenPath(t.file).forbidden) continue;
      yield await readFile(t.file, "utf8");
    } catch {
      /* forbidden or unreadable: never read */
    }
  }
}

export async function loadHistory(env: CliEnv, includedRepos: string[]): Promise<SessionHistory[]> {
  const out: SessionHistory[] = [];
  for await (const text of transcriptTexts(env, includedRepos)) out.push(...sessionsFromTranscript(text));
  out.sort((a, b) => (a.episodes[0]!.start < b.episodes[0]!.start ? -1 : 1));
  addGitChanges(out);
  return out;
}

/** The same transcripts as parsed turns, for the decision extractor. */
export async function* parseHistoryTurns(env: CliEnv, includedRepos: string[]): AsyncGenerator<ParsedTurn[]> {
  for await (const text of transcriptTexts(env, includedRepos)) yield parseTranscriptText(text);
}
