/**
 * `personify forget`: delete one rule, or `--all` to wipe ~/.personify and uninstall hooks.
 *
 * --all asks first (default No) unless --yes. It stops the daemon, removes hooks from every agent
 * config, then deletes the personify directory. Backups the installers made next to your agent
 * configs are copies of YOUR files, so they're listed and only deleted if you say yes
 * (default No; --yes never deletes them).
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import Database from "better-sqlite3";
import { openStore } from "../daemon/store.js";
import { clearQueue, readShare, updateShare } from "../share/state.js";
import { tildify } from "../ingest/privacy/paths.js";
import type { CliEnv } from "./env.js";
import { summaryFile } from "../v3/log.js";
import type { Prompter } from "./io.js";
import { auditFile } from "../ui/audit.js";
import { matchRules } from "./rulesCmd.js";
import { FORGOTTEN_KEY, rememberForgotten, type Forgotten } from "../engine/forgotten.js";
import type { LoginItemDeps } from "./loginItem.js";
import { disconnect } from "./disconnect.js";
import { realDaemon, type DaemonControl } from "./daemonControl.js";

export function listBackups(env: CliEnv): string[] {
  const out: string[] = [];
  for (const dir of [dirname(env.claudeSettingsPath), dirname(env.cursorHooksPath), env.codexDir]) {
    try {
      for (const f of readdirSync(dir)) if (f.includes("personify-backup-") || f.endsWith(".personify.bak")) out.push(join(dir, f));
    } catch {
      /* dir missing */
    }
  }
  return out.sort();
}

export interface ForgetAllResult {
  lines: string[];
  wiped: boolean;
}

export async function forgetAll(env: CliEnv, io: Prompter, opts: { yes?: boolean; daemon?: DaemonControl; login?: LoginItemDeps } = {}): Promise<ForgetAllResult> {
  if (basename(env.personifyDir) !== ".personify" || env.personifyDir === env.home) {
    return { lines: ["  Refusing to wipe: the data directory is not a .personify folder."], wiped: false };
  }
  io.print("This will:");
  io.print("  - stop the Personify background service");
  io.print("  - disconnect Claude Code, Cursor and Codex (your other settings are kept)");
  io.print(`  - DELETE ${tildify(env.personifyDir, env.home)}: every rule, decision, setting and the audit log`);
  if (readShare(env.personifyDir)?.installId) io.print("  What you already shared stays on the server. To delete it, first run: personify share --delete");
  if (!opts.yes && !(await io.confirm("Wipe everything?"))) return { lines: ["  Cancelled. Nothing was changed."], wiped: false };

  const lines: string[] = [];
  const dc = await disconnect(env, opts.daemon ?? realDaemon, opts.login);
  lines.push(...dc.lines.filter((l) => !l.includes("still in") && !l.includes("forget --all")));
  if (dc.failures > 0) {
    // Hooks that couldn't be removed would point at a daemon whose data we're about to delete. Stop here.
    lines.push("", "  Nothing was deleted: an agent couldn't be disconnected. Fix the file above, then run: personify forget --all");
    return { lines, wiped: false };
  }
  if (existsSync(env.personifyDir)) rmSync(env.personifyDir, { recursive: true, force: true });
  lines.push(`  Deleted ${tildify(env.personifyDir, env.home)}.`);
  const backups = listBackups(env);
  if (backups.length > 0) {
    io.print(lines.join("\n"));
    lines.length = 0;
    io.print();
    io.print("  Config backups made by the installers (copies of your own files):");
    for (const b of backups) io.print(`    ${tildify(b, env.home)}`);
    if (!opts.yes && (await io.confirm("Delete these backups too?"))) {
      for (const b of backups) rmSync(b, { force: true });
      lines.push(`  Deleted ${backups.length} backup${backups.length === 1 ? "" : "s"}.`);
    } else {
      lines.push("  Backups left in place.");
    }
  }
  return { lines, wiped: true };
}

/** Delete a single rule by id or unique id prefix. */
export function forgetRule(env: CliEnv, idOrPrefix: string): { lines: string[]; ok: boolean } {
  if (!existsSync(env.dbPath)) return { lines: ["  Nothing learned yet."], ok: false };
  const store = openStore(env.dbPath);
  const rules = store.listRules();
  store.close();
  if (!idOrPrefix) {
    const lines = ["  Say which one: personify forget 3, or: personify forget the bash one   (--all wipes everything)", ""];
    for (const r of rules) lines.push(`  ${r.id.slice(0, 8)}  ${r.text}`);
    return { lines, ok: false };
  }
  const matches = matchRules(rules, idOrPrefix);
  if (matches.length !== 1) {
    return { lines: [matches.length === 0 ? `  No rule matches "${idOrPrefix}".` : `  "${idOrPrefix}" matches ${matches.length} rules; use more characters.`], ok: false };
  }
  // Noted first, so a re-run of init can't bring it back.
  const notes = openStore(env.dbPath);
  rememberForgotten(notes, matches[0]!);
  notes.close();
  // The Store interface has no delete; remove the row directly (schema: rules.id).
  const db = new Database(env.dbPath);
  try {
    db.prepare("DELETE FROM rules WHERE id = ?").run(matches[0]!.id);
  } finally {
    db.close();
  }
  return { lines: [`  Deleted rule: ${matches[0]!.text}`, `  It stays deleted. To undo: personify rules restore ${matches[0]!.id.slice(0, 8)}`], ok: true };
}

export interface ForgetRepoResult {
  lines: string[];
  deleted: boolean;
  decisions: number;
  rules: number;
}

/** Rules that only exist for this repo. Global and phase-only rules are never touched. */
const ruleBelongsToRepo = (scope: { kind: string; repo?: string }, repo: string): boolean =>
  (scope.kind === "repo" || scope.kind === "repo_phase") && scope.repo === repo;

/**
 * `personify forget --repo <name>`: delete every decision recorded in one repo and every rule scoped
 * to it. Shows the counts and asks first (default No) unless --yes. Events, tasks, global rules and
 * your settings are left alone, and the daemon is not touched (SQLite handles the concurrent write).
 */
export async function forgetRepo(env: CliEnv, io: Prompter, repo: string, opts: { yes?: boolean } = {}): Promise<ForgetRepoResult> {
  const none = (lines: string[]): ForgetRepoResult => ({ lines, deleted: false, decisions: 0, rules: 0 });
  if (!repo) return none(["  Usage: personify forget --repo <name>"]);
  if (!existsSync(env.dbPath)) return none(["  Nothing learned yet."]);

  const db = new Database(env.dbPath);
  try {
    const decisionCount = (db.prepare("SELECT COUNT(*) AS n FROM decisions WHERE repo = ?").get(repo) as { n: number }).n;
    const ruleRows = (db.prepare("SELECT id, data FROM rules").all() as { id: string; data: string }[]).filter((r) => {
      try {
        return ruleBelongsToRepo((JSON.parse(r.data) as { scope: { kind: string; repo?: string } }).scope, repo);
      } catch {
        return false;
      }
    });
    // The v3 call log and the session summaries written from it.
    const hasV3 = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'v3_decisions'").get() !== undefined;
    const callCount = hasV3 ? (db.prepare("SELECT COUNT(*) AS n FROM v3_decisions WHERE repo = ?").get(repo) as { n: number }).n : 0;
    const sessions = hasV3 ? (db.prepare("SELECT DISTINCT session_id AS id FROM v3_decisions WHERE repo = ? AND session_id IS NOT NULL").all(repo) as { id: string }[]).map((x) => x.id) : [];
    if (decisionCount === 0 && ruleRows.length === 0 && callCount === 0) {
      const known = db.prepare("SELECT repo, COUNT(*) AS n FROM decisions WHERE repo IS NOT NULL GROUP BY repo ORDER BY n DESC").all() as { repo: string; n: number }[];
      const lines = [`  No decisions or rules found for repo "${repo}".`];
      if (known.length > 0) {
        lines.push("  Repos with records (names must match exactly):");
        for (const k of known) lines.push(`    ${k.repo}  (${k.n})`);
      }
      return none(lines);
    }

    io.print(`This will permanently delete from repo "${repo}":`);
    io.print(`  - ${decisionCount} decision record${decisionCount === 1 ? "" : "s"}`);
    io.print(`  - ${ruleRows.length} rule${ruleRows.length === 1 ? "" : "s"} scoped to this repo`);
    if (callCount) io.print(`  - ${callCount} logged call${callCount === 1 ? "" : "s"} and the session summaries for them`);
    io.print("  Global rules, other repos and your settings are not touched.");
    if (!opts.yes && !(await io.confirm(`Delete these from "${repo}"?`))) {
      return none(["  Cancelled. Nothing was changed."]);
    }

    db.transaction(() => {
      const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name));
      for (const t of ["behaviour_log", "behaviour_modes", "turn_feedback", "trust_levels"]) {
        if (tables.has(t)) db.prepare(`DELETE FROM ${t} WHERE repo = ?`).run(repo);
      }
      db.prepare("DELETE FROM decisions WHERE repo = ?").run(repo);
      if (hasV3) db.prepare("DELETE FROM v3_decisions WHERE repo = ?").run(repo);
      if (tables.has("kv")) {
        // Session state holds the repo's uncommitted paths at the last prompt.
        for (const id of sessions) db.prepare("DELETE FROM kv WHERE key = ?").run(`v3:s:${id}`);
        const row = db.prepare("SELECT value FROM kv WHERE key = 'agent_never'").get() as { value: string } | undefined;
        if (row) {
          const kept = (JSON.parse(row.value) as { repo?: string }[]).filter((r) => r.repo !== repo);
          db.prepare("UPDATE kv SET value = ? WHERE key = 'agent_never'").run(JSON.stringify(kept));
        }
      }
      if (tables.has("kv")) {
        // Rules you deleted earlier stay deleted, but this repo's wording of them goes.
        const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(FORGOTTEN_KEY) as { value: string } | undefined;
        if (row) {
          const list = (JSON.parse(row.value) as Forgotten[]).map(({ rule, ...f }) => (rule && !ruleBelongsToRepo(rule.scope, repo) ? { ...f, rule } : f));
          db.prepare("UPDATE kv SET value = ? WHERE key = ?").run(JSON.stringify(list), FORGOTTEN_KEY);
        }
      }
      const del = db.prepare("DELETE FROM rules WHERE id = ?");
      for (const r of ruleRows) del.run(r.id);
    })();
    // Anything waiting to be shared was built before this; it is built again without the repo.
    clearQueue(env.personifyDir);
    updateShare(env.personifyDir, ({ sent: _s, lastBuiltAt: _b, ...rest }) => rest);
    for (const id of sessions) for (const f of [summaryFile(env.personifyDir, id), auditFile(env.personifyDir, id)]) rmSync(f, { force: true });
    // "Last active" and the day's counts named this repo.
    db.prepare("DELETE FROM kv WHERE key = 'ui:last-seen' AND value LIKE ?").run(`%"repo":${JSON.stringify(repo)}%`);
    return {
      lines: [`  Deleted ${decisionCount} decision${decisionCount === 1 ? "" : "s"} and ${ruleRows.length} rule${ruleRows.length === 1 ? "" : "s"} from "${repo}".`],
      deleted: true,
      decisions: decisionCount,
      rules: ruleRows.length,
    };
  } finally {
    db.close();
  }
}
