/**
 * SQLite store for personify (Track B).
 *
 * Privacy: persists only the shapes defined in src/shared/schema.ts. There is
 * deliberately no raw-payload column. Nested objects are stored as JSON in a
 * `data` column; key fields are mirrored as real columns for indexing.
 */
import Database from "better-sqlite3";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {
  AgentEvent,
  AgentName,
  AutonomySetting,
  BehaviourKind,
  BehaviourRecord,
  CalibrationPoint,
  Decision,
  DecisionType,
  DriftEvent,
  Rule,
  Task,
  TrustSetting,
  TurnFeedback,
  UserSettings,
} from "../shared/schema.js";

import type { ExtraLabel, LabelSource, WorkRecord } from "../engine/behaviour/workTypes.js";
import type { V3Record, V3Source } from "../v3/record.js";
import { isForgotten, unforget } from "../engine/forgotten.js";

export const SCHEMA_VERSION = 6;

/**
 * An escalation waiting for the user (Track B writes, Track C's `inbox` reads).
 * `id` is the decisionId, so repeated escalations of one decision collapse to one record.
 * `question` is a short, control-char-stripped, length-capped agent question, never a prompt.
 */
export interface InboxRecord {
  id: string;
  decisionId: string;
  sessionId: string;
  agent: AgentName;
  repo?: string;
  question: string;
  status: "open" | "answered" | "dismissed";
  createdAt: string;
  resolvedAt?: string;
  /** Absent = an escalation (older rows). "held" = denied while the user was away and still needs them. */
  kind?: "escalation" | "question" | "held";
  /** Enough to act on a held item later: tool name and a redacted description. */
  tool?: string;
  what?: string;
}

export interface BehaviourFilter {
  behaviour?: BehaviourKind;
  category?: DecisionType;
  repo?: string;
  sessionId?: string;
  /** ISO timestamp, inclusive. */
  since?: string;
}

/** ~/.personify, or $PERSONIFY_HOME when set (tests, scratch runs). */
export function personifyHome(): string {
  return process.env.PERSONIFY_HOME || join(homedir(), ".personify");
}

export function defaultDbPath(): string {
  return join(personifyHome(), "personify.db");
}

export interface DecisionFilter {
  type?: DecisionType;
  taskId?: string;
  repo?: string;
  limit?: number;
}

export interface Store {
  insertEvent(e: AgentEvent): void;
  getEvent(id: string): AgentEvent | undefined;
  listEventsBySession(sessionId: string): AgentEvent[];

  upsertDecision(d: Decision): void;
  getDecision(id: string): Decision | undefined;
  listDecisions(filter?: DecisionFilter): Decision[];
  /** The repos that have decisions, without reading them. */
  decisionRepos(): string[];

  upsertRule(r: Rule): void;
  listRules(opts?: { activeOnly?: boolean }): Rule[];

  upsertTask(t: Task): void;
  getTask(id: string): Task | undefined;

  insertDriftEvent(d: DriftEvent): void;
  listDriftEvents(opts?: { taskId?: string; sessionId?: string }): DriftEvent[];

  insertCalibrationPoint(p: CalibrationPoint): void;
  listCalibrationPoints(decisionType?: DecisionType): CalibrationPoint[];

  upsertAutonomy(a: AutonomySetting): void;
  listAutonomy(): AutonomySetting[];

  saveSettings(s: UserSettings): void;
  getSettings(userId?: string): UserSettings | undefined;

  /** Insert an inbox record. Returns false (and changes nothing) if one with this id exists. */
  insertInbox(r: InboxRecord): boolean;
  listInbox(opts?: { status?: InboxRecord["status"] }): InboxRecord[];
  resolveInbox(id: string, status: "answered" | "dismissed"): boolean;

  /** Mark/unmark a session as just-compacted. Stores only session id + flag + timestamp. */
  setCompacted(sessionId: string, value: boolean): void;
  /** Atomically returns true and clears the flag only if it was set; else false. */
  consumeCompacted(sessionId: string): boolean;

  upsertBehaviour(r: BehaviourRecord): void;
  getBehaviour(id: string): BehaviourRecord | undefined;
  /** Oldest first. */
  listBehaviour(filter?: BehaviourFilter): BehaviourRecord[];

  /** Per (behaviour key, repo); repo "" = every repo. */
  setBehaviourMode(key: string, repo: string, mode: "shadow" | "auto"): void;
  listBehaviourModes(): { name: string; repo: string; mode: "shadow" | "auto" }[];

  insertTurnFeedback(f: TurnFeedback): void;
  listTurnFeedback(): TurnFeedback[];

  setTrust(t: TrustSetting): void;
  listTrust(): TrustSetting[];

  /** Small settings and bookmarks (away mode, last user message time, ...). */
  getKv(key: string): string | undefined;
  setKv(key: string, value: string): void;

  /** Agent turns that changed files, and what the user did about them. */
  upsertWork(r: WorkRecord): void;
  getWork(id: string): WorkRecord | undefined;
  /** Oldest first. */
  listWork(filter?: { sessionId?: string; repo?: string; since?: string }): WorkRecord[];

  /** Labels from outside live use (setup quiz, PR reviews). Never counted toward readiness. */
  upsertLabel(l: ExtraLabel): void;
  listLabels(source?: LabelSource): ExtraLabel[];

  /** v3: every decision, whatever its source (live calls, history, reviews, quiz). */
  upsertV3(r: V3Record): void;
  getV3(id: string): V3Record | undefined;
  /** Oldest first. */
  listV3(filter?: { sessionId?: string; repo?: string; source?: V3Source; kind?: string; since?: string }): V3Record[];

  close(): void;
}

const MIGRATIONS: string[] = [
  // v1
  `
  CREATE TABLE events (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    agent TEXT NOT NULL,
    kind TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    repo TEXT,
    data TEXT NOT NULL
  );
  CREATE INDEX idx_events_session ON events(session_id, timestamp);
  CREATE INDEX idx_events_kind ON events(kind, timestamp);

  CREATE TABLE decisions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    type TEXT NOT NULL,
    source TEXT NOT NULL,
    task_id TEXT,
    repo TEXT,
    data TEXT NOT NULL
  );
  CREATE INDEX idx_decisions_type_ts ON decisions(type, timestamp);
  CREATE INDEX idx_decisions_task ON decisions(task_id);
  CREATE INDEX idx_decisions_ts ON decisions(timestamp);

  CREATE TABLE rules (
    id TEXT PRIMARY KEY,
    decision_type TEXT NOT NULL,
    strength TEXT NOT NULL,
    active INTEGER NOT NULL,
    last_seen TEXT NOT NULL,
    data TEXT NOT NULL
  );
  CREATE INDEX idx_rules_type_active ON rules(decision_type, active);

  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    agent TEXT NOT NULL,
    started_at TEXT NOT NULL,
    data TEXT NOT NULL
  );
  CREATE INDEX idx_tasks_session ON tasks(session_id, started_at);

  CREATE TABLE drift_events (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    step INTEGER NOT NULL,
    timestamp TEXT NOT NULL,
    data TEXT NOT NULL
  );
  CREATE INDEX idx_drift_task ON drift_events(task_id, step);
  CREATE INDEX idx_drift_session ON drift_events(session_id, step);

  CREATE TABLE calibration_points (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    decision_type TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    data TEXT NOT NULL
  );
  CREATE INDEX idx_calib_type_ts ON calibration_points(decision_type, timestamp);

  CREATE TABLE autonomy_settings (
    decision_type TEXT PRIMARY KEY,
    mode TEXT NOT NULL,
    data TEXT NOT NULL
  );

  CREATE TABLE user_settings (
    user_id TEXT PRIMARY KEY,
    data TEXT NOT NULL
  );
  `,
  // v2: per-session compaction flag (session id + boolean + timestamp only)
  `
  CREATE TABLE session_flags (
    session_id TEXT PRIMARY KEY,
    compacted INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
  `,
  // v3: escalation inbox
  `
  CREATE TABLE inbox (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    data TEXT NOT NULL
  );
  CREATE INDEX idx_inbox_status ON inbox(status, created_at);
  `,
  // v4: behaviours beyond permission prompts, per-repo trust, away state. Additive only.
  `
  CREATE TABLE IF NOT EXISTS behaviour_log (
    id TEXT PRIMARY KEY,
    behaviour TEXT NOT NULL,
    category TEXT NOT NULL,
    repo TEXT,
    session_id TEXT NOT NULL,
    ts TEXT NOT NULL,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_behaviour_key ON behaviour_log(behaviour, category, ts);
  CREATE INDEX IF NOT EXISTS idx_behaviour_session ON behaviour_log(session_id, ts);

  CREATE TABLE IF NOT EXISTS behaviour_modes (
    key TEXT NOT NULL,
    repo TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (key, repo)
  );

  CREATE TABLE IF NOT EXISTS turn_feedback (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    ts TEXT NOT NULL,
    repo TEXT,
    data TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS trust_levels (
    category TEXT NOT NULL,
    repo TEXT NOT NULL DEFAULT '',
    level TEXT NOT NULL,
    source TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (category, repo)
  );

  CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // v5: judging the work itself, and labels from the quiz and PR reviews. Additive only.
  `
  CREATE TABLE IF NOT EXISTS work_log (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    repo TEXT,
    ts TEXT NOT NULL,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_work_session ON work_log(session_id, ts);
  CREATE INDEX IF NOT EXISTS idx_work_ts ON work_log(ts);

  CREATE TABLE IF NOT EXISTS extra_labels (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    repo TEXT,
    ts TEXT NOT NULL,
    data TEXT NOT NULL
  );
  `,
  // v6: one record per decision for the v3 model, log and review. Additive only.
  `
  CREATE TABLE IF NOT EXISTS v3_decisions (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    repo TEXT,
    ts TEXT NOT NULL,
    kind TEXT NOT NULL,
    source TEXT NOT NULL,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_v3_session ON v3_decisions(session_id, ts);
  CREATE INDEX IF NOT EXISTS idx_v3_kind ON v3_decisions(kind, ts);
  `,
];

function migrate(db: Database.Database): void {
  const current = db.pragma("user_version", { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}

export function openStore(dbPath?: string): Store {
  const path = dbPath ?? defaultDbPath();
  const inMemory = path === ":memory:" || path === "";
  if (!inMemory) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }
  const db = new Database(path);
  if (!inMemory) {
    try {
      chmodSync(path, 0o600);
    } catch {
      /* best effort */
    }
    db.pragma("journal_mode = WAL");
  }
  db.pragma("foreign_keys = OFF");
  migrate(db);

  const parse = <T>(row: { data: string } | undefined): T | undefined =>
    row ? (JSON.parse(row.data) as T) : undefined;
  const parseAll = <T>(rows: { data: string }[]): T[] => rows.map((r) => JSON.parse(r.data) as T);
  const json = (v: unknown): string => JSON.stringify(v);

  const q = {
    insertEvent: db.prepare(
      `INSERT OR REPLACE INTO events (id, session_id, agent, kind, timestamp, repo, data)
       VALUES (@id, @session_id, @agent, @kind, @timestamp, @repo, @data)`,
    ),
    getEvent: db.prepare(`SELECT data FROM events WHERE id = ?`),
    eventsBySession: db.prepare(
      `SELECT data FROM events WHERE session_id = ? ORDER BY timestamp ASC, rowid ASC`,
    ),

    upsertDecision: db.prepare(
      `INSERT INTO decisions (id, user_id, timestamp, type, source, task_id, repo, data)
       VALUES (@id, @user_id, @timestamp, @type, @source, @task_id, @repo, @data)
       ON CONFLICT(id) DO UPDATE SET user_id=excluded.user_id, timestamp=excluded.timestamp,
         type=excluded.type, source=excluded.source, task_id=excluded.task_id,
         repo=excluded.repo, data=excluded.data`,
    ),
    getDecision: db.prepare(`SELECT data FROM decisions WHERE id = ?`),

    upsertRule: db.prepare(
      `INSERT INTO rules (id, decision_type, strength, active, last_seen, data)
       VALUES (@id, @decision_type, @strength, @active, @last_seen, @data)
       ON CONFLICT(id) DO UPDATE SET decision_type=excluded.decision_type,
         strength=excluded.strength, active=excluded.active,
         last_seen=excluded.last_seen, data=excluded.data`,
    ),
    listRules: db.prepare(`SELECT data FROM rules ORDER BY last_seen DESC, id ASC`),
    listActiveRules: db.prepare(
      `SELECT data FROM rules WHERE active = 1 ORDER BY last_seen DESC, id ASC`,
    ),

    upsertTask: db.prepare(
      `INSERT INTO tasks (id, session_id, agent, started_at, data)
       VALUES (@id, @session_id, @agent, @started_at, @data)
       ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id, agent=excluded.agent,
         started_at=excluded.started_at, data=excluded.data`,
    ),
    getTask: db.prepare(`SELECT data FROM tasks WHERE id = ?`),

    insertDrift: db.prepare(
      `INSERT OR REPLACE INTO drift_events (id, task_id, session_id, step, timestamp, data)
       VALUES (@id, @task_id, @session_id, @step, @timestamp, @data)`,
    ),
    driftAll: db.prepare(`SELECT data FROM drift_events ORDER BY timestamp ASC, step ASC`),
    driftByTask: db.prepare(
      `SELECT data FROM drift_events WHERE task_id = ? ORDER BY step ASC, timestamp ASC`,
    ),
    driftBySession: db.prepare(
      `SELECT data FROM drift_events WHERE session_id = ? ORDER BY step ASC, timestamp ASC`,
    ),
    driftByBoth: db.prepare(
      `SELECT data FROM drift_events WHERE task_id = ? AND session_id = ? ORDER BY step ASC, timestamp ASC`,
    ),

    insertCalib: db.prepare(
      `INSERT INTO calibration_points (decision_type, timestamp, data)
       VALUES (@decision_type, @timestamp, @data)`,
    ),
    calibAll: db.prepare(`SELECT data FROM calibration_points ORDER BY seq ASC`),
    calibByType: db.prepare(
      `SELECT data FROM calibration_points WHERE decision_type = ? ORDER BY seq ASC`,
    ),

    upsertAutonomy: db.prepare(
      `INSERT INTO autonomy_settings (decision_type, mode, data)
       VALUES (@decision_type, @mode, @data)
       ON CONFLICT(decision_type) DO UPDATE SET mode=excluded.mode, data=excluded.data`,
    ),
    listAutonomy: db.prepare(`SELECT data FROM autonomy_settings ORDER BY decision_type ASC`),

    saveSettings: db.prepare(
      `INSERT INTO user_settings (user_id, data) VALUES (@user_id, @data)
       ON CONFLICT(user_id) DO UPDATE SET data=excluded.data`,
    ),
    getSettings: db.prepare(`SELECT data FROM user_settings WHERE user_id = ?`),
    firstSettings: db.prepare(`SELECT data FROM user_settings ORDER BY rowid ASC LIMIT 1`),

    insertInbox: db.prepare(
      `INSERT OR IGNORE INTO inbox (id, session_id, status, created_at, data)
       VALUES (@id, @session_id, @status, @created_at, @data)`,
    ),
    inboxAll: db.prepare(`SELECT data FROM inbox ORDER BY created_at ASC, rowid ASC`),
    inboxByStatus: db.prepare(
      `SELECT data FROM inbox WHERE status = ? ORDER BY created_at ASC, rowid ASC`,
    ),
    getInbox: db.prepare(`SELECT data FROM inbox WHERE id = ? AND status = 'open'`),
    updateInbox: db.prepare(`UPDATE inbox SET status = @status, data = @data WHERE id = @id`),

    setCompacted: db.prepare(
      `INSERT INTO session_flags (session_id, compacted, updated_at)
       VALUES (@session_id, @compacted, @updated_at)
       ON CONFLICT(session_id) DO UPDATE SET compacted=excluded.compacted, updated_at=excluded.updated_at`,
    ),
    getCompacted: db.prepare(`SELECT compacted FROM session_flags WHERE session_id = ?`),
    clearCompacted: db.prepare(
      `UPDATE session_flags SET compacted = 0, updated_at = ? WHERE session_id = ? AND compacted = 1`,
    ),
  };

  const consumeTx = db.transaction((sessionId: string): boolean => {
    const row = q.getCompacted.get(sessionId) as { compacted: number } | undefined;
    if (!row || row.compacted !== 1) return false;
    return q.clearCompacted.run(new Date().toISOString(), sessionId).changes > 0;
  });

  return {
    upsertBehaviour(r) {
      db.prepare(
        `INSERT INTO behaviour_log (id, behaviour, category, repo, session_id, ts, data)
         VALUES (@id, @behaviour, @category, @repo, @session_id, @ts, @data)
         ON CONFLICT(id) DO UPDATE SET category=excluded.category, repo=excluded.repo, ts=excluded.ts, data=excluded.data`,
      ).run({ id: r.id, behaviour: r.behaviour, category: r.category, repo: r.repo ?? null, session_id: r.sessionId, ts: r.ts, data: json(r) });
    },
    getBehaviour: (id) => parse<BehaviourRecord>(db.prepare(`SELECT data FROM behaviour_log WHERE id = ?`).get(id) as { data: string } | undefined),
    listBehaviour(filter = {}) {
      const where: string[] = [];
      const params: Record<string, unknown> = {};
      const eq: [string, unknown][] = [["behaviour", filter.behaviour], ["category", filter.category], ["repo", filter.repo], ["session_id", filter.sessionId]];
      for (const [col, v] of eq) {
        if (v === undefined) continue;
        where.push(`${col} = @${col}`);
        params[col] = v;
      }
      if (filter.since !== undefined) {
        where.push("ts >= @since");
        params.since = filter.since;
      }
      const sql = `SELECT data FROM behaviour_log${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY ts ASC, rowid ASC`;
      return parseAll<BehaviourRecord>(db.prepare(sql).all(params) as { data: string }[]);
    },

    setBehaviourMode(key, repo, mode) {
      db.prepare(
        `INSERT INTO behaviour_modes (key, repo, mode, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(key, repo) DO UPDATE SET mode=excluded.mode, updated_at=excluded.updated_at`,
      ).run(key, repo, mode, new Date().toISOString());
    },
    listBehaviourModes: () => db.prepare(`SELECT key AS name, repo, mode FROM behaviour_modes ORDER BY name, repo`).all() as { name: string; repo: string; mode: "shadow" | "auto" }[],

    insertTurnFeedback(f) {
      db.prepare(`INSERT OR REPLACE INTO turn_feedback (id, session_id, ts, repo, data) VALUES (?, ?, ?, ?, ?)`).run(f.id, f.sessionId, f.timestamp, f.repo ?? null, json(f));
    },
    listTurnFeedback: () => parseAll<TurnFeedback>(db.prepare(`SELECT data FROM turn_feedback ORDER BY ts ASC, rowid ASC`).all() as { data: string }[]),

    setTrust(t) {
      db.prepare(
        `INSERT INTO trust_levels (category, repo, level, source, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(category, repo) DO UPDATE SET level=excluded.level, source=excluded.source, updated_at=excluded.updated_at`,
      ).run(t.category, t.repo, t.level, t.source, new Date().toISOString());
    },
    listTrust: () => db.prepare(`SELECT category, repo, level, source FROM trust_levels ORDER BY category, repo`).all() as TrustSetting[],

    getKv: (key) => (db.prepare(`SELECT value FROM kv WHERE key = ?`).get(key) as { value: string } | undefined)?.value,
    setKv(key, value) {
      db.prepare(`INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, value);
    },

    setCompacted(sessionId, value) {
      q.setCompacted.run({
        session_id: sessionId,
        compacted: value ? 1 : 0,
        updated_at: new Date().toISOString(),
      });
    },
    consumeCompacted: (sessionId) => consumeTx.immediate(sessionId),

    insertInbox(r) {
      return (
        q.insertInbox.run({
          id: r.id,
          session_id: r.sessionId,
          status: r.status,
          created_at: r.createdAt,
          data: json(r),
        }).changes > 0
      );
    },
    listInbox: (opts) =>
      parseAll<InboxRecord>(
        (opts?.status ? q.inboxByStatus.all(opts.status) : q.inboxAll.all()) as { data: string }[],
      ),
    resolveInbox(id, status) {
      const cur = parse<InboxRecord>(q.getInbox.get(id) as { data: string } | undefined);
      if (!cur) return false;
      const next: InboxRecord = { ...cur, status, resolvedAt: new Date().toISOString() };
      return q.updateInbox.run({ id, status, data: json(next) }).changes > 0;
    },

    insertEvent(e) {
      q.insertEvent.run({
        id: e.id,
        session_id: e.sessionId,
        agent: e.agent,
        kind: e.kind,
        timestamp: e.timestamp,
        repo: e.repo ?? null,
        data: json(e),
      });
    },
    getEvent: (id) => parse<AgentEvent>(q.getEvent.get(id) as { data: string } | undefined),
    listEventsBySession: (sessionId) =>
      parseAll<AgentEvent>(q.eventsBySession.all(sessionId) as { data: string }[]),

    upsertDecision(d) {
      q.upsertDecision.run({
        id: d.id,
        user_id: d.userId,
        timestamp: d.timestamp,
        type: d.type,
        source: d.source,
        task_id: d.taskId ?? null,
        repo: d.context.repo ?? null,
        data: json(d),
      });
    },
    getDecision: (id) => parse<Decision>(q.getDecision.get(id) as { data: string } | undefined),
    decisionRepos: () => (db.prepare(`SELECT DISTINCT repo FROM decisions WHERE repo IS NOT NULL AND repo != ''`).all() as { repo: string }[]).map((x) => x.repo),
    listDecisions(filter = {}) {
      const where: string[] = [];
      const params: Record<string, unknown> = {};
      if (filter.type) {
        where.push("type = @type");
        params.type = filter.type;
      }
      if (filter.taskId) {
        where.push("task_id = @task_id");
        params.task_id = filter.taskId;
      }
      if (filter.repo) {
        where.push("repo = @repo");
        params.repo = filter.repo;
      }
      let sql = `SELECT data FROM decisions${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY timestamp ASC, id ASC`;
      if (filter.limit !== undefined) {
        sql += " LIMIT @limit";
        params.limit = filter.limit;
      }
      return parseAll<Decision>(db.prepare(sql).all(params) as { data: string }[]);
    },

    upsertRule(r) {
      // A rule you deleted is never learned back; saying it yourself puts it back.
      if (r.confirmedByUser) unforget(this, r);
      else if (isForgotten(this, r)) return;
      q.upsertRule.run({
        id: r.id,
        decision_type: r.decisionType,
        strength: r.strength,
        active: r.active ? 1 : 0,
        last_seen: r.lastSeen,
        data: json(r),
      });
    },
    listRules: (opts) =>
      parseAll<Rule>(
        (opts?.activeOnly ? q.listActiveRules : q.listRules).all() as { data: string }[],
      ),

    upsertTask(t) {
      q.upsertTask.run({
        id: t.id,
        session_id: t.sessionId,
        agent: t.agent,
        started_at: t.startedAt,
        data: json(t),
      });
    },
    getTask: (id) => parse<Task>(q.getTask.get(id) as { data: string } | undefined),

    insertDriftEvent(d) {
      q.insertDrift.run({
        id: d.id,
        task_id: d.taskId,
        session_id: d.sessionId,
        step: d.step,
        timestamp: d.timestamp,
        data: json(d),
      });
    },
    listDriftEvents(opts = {}) {
      let rows: unknown[];
      if (opts.taskId && opts.sessionId) rows = q.driftByBoth.all(opts.taskId, opts.sessionId);
      else if (opts.taskId) rows = q.driftByTask.all(opts.taskId);
      else if (opts.sessionId) rows = q.driftBySession.all(opts.sessionId);
      else rows = q.driftAll.all();
      return parseAll<DriftEvent>(rows as { data: string }[]);
    },

    insertCalibrationPoint(p) {
      q.insertCalib.run({ decision_type: p.decisionType, timestamp: p.timestamp, data: json(p) });
    },
    listCalibrationPoints: (t) =>
      parseAll<CalibrationPoint>(
        (t ? q.calibByType.all(t) : q.calibAll.all()) as { data: string }[],
      ),

    upsertAutonomy(a) {
      q.upsertAutonomy.run({ decision_type: a.decisionType, mode: a.mode, data: json(a) });
    },
    listAutonomy: () => parseAll<AutonomySetting>(q.listAutonomy.all() as { data: string }[]),

    saveSettings(s) {
      q.saveSettings.run({ user_id: s.userId, data: json(s) });
    },
    getSettings(userId) {
      const row = (userId ? q.getSettings.get(userId) : q.firstSettings.get()) as
        | { data: string }
        | undefined;
      return parse<UserSettings>(row);
    },

    upsertWork(r) {
      db.prepare(
        `INSERT INTO work_log (id, session_id, repo, ts, data) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id, repo=excluded.repo, ts=excluded.ts, data=excluded.data`,
      ).run(r.id, r.sessionId, r.repo ?? null, r.ts, json(r));
    },
    getWork: (id) => parse<WorkRecord>(db.prepare(`SELECT data FROM work_log WHERE id = ?`).get(id) as { data: string } | undefined),
    listWork(f = {}) {
      const where: string[] = [];
      const args: string[] = [];
      if (f.sessionId) where.push("session_id = ?"), args.push(f.sessionId);
      if (f.repo) where.push("repo = ?"), args.push(f.repo);
      if (f.since) where.push("ts >= ?"), args.push(f.since);
      const sql = `SELECT data FROM work_log${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY ts ASC, rowid ASC`;
      return parseAll<WorkRecord>(db.prepare(sql).all(...args) as { data: string }[]);
    },
    upsertLabel(l) {
      db.prepare(
        `INSERT INTO extra_labels (id, source, repo, ts, data) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET source=excluded.source, repo=excluded.repo, ts=excluded.ts, data=excluded.data`,
      ).run(l.id, l.source, l.repo ?? null, l.ts, json(l));
    },
    listLabels: (source) =>
      parseAll<ExtraLabel>(
        (source
          ? db.prepare(`SELECT data FROM extra_labels WHERE source = ? ORDER BY ts ASC, rowid ASC`).all(source)
          : db.prepare(`SELECT data FROM extra_labels ORDER BY ts ASC, rowid ASC`).all()) as { data: string }[],
      ),

    upsertV3(r) {
      db.prepare(
        `INSERT INTO v3_decisions (id, session_id, repo, ts, kind, source, data) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id, repo=excluded.repo, ts=excluded.ts, kind=excluded.kind, source=excluded.source, data=excluded.data`,
      ).run(r.id, r.sessionId ?? null, r.repo ?? null, r.ts, r.kind, r.source, json(r));
    },
    getV3: (id) => parse<V3Record>(db.prepare(`SELECT data FROM v3_decisions WHERE id = ?`).get(id) as { data: string } | undefined),
    listV3(f = {}) {
      const where: string[] = [];
      const args: string[] = [];
      if (f.sessionId) where.push("session_id = ?"), args.push(f.sessionId);
      if (f.repo) where.push("repo = ?"), args.push(f.repo);
      if (f.source) where.push("source = ?"), args.push(f.source);
      if (f.kind) where.push("kind = ?"), args.push(f.kind);
      if (f.since) where.push("ts >= ?"), args.push(f.since);
      const sql = `SELECT data FROM v3_decisions${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY ts ASC, rowid ASC`;
      return parseAll<V3Record>(db.prepare(sql).all(...args) as { data: string }[]);
    },

    close() {
      db.close();
    },
  };
}

/**
 * A store over a throwaway COPY of the database, for read-only commands (status, audit, report,
 * replay --dry-run). Opening the real file would migrate it under a running daemon; the copy takes
 * the migration instead and is deleted on close. Writes through it are lost on purpose.
 */
export function openSnapshotStore(dbPath: string = defaultDbPath()): Store {
  const dir = mkdtempSync(join(tmpdir(), "personify-snap-"));
  const copy = join(dir, "snapshot.db");
  for (const suffix of ["", "-wal"]) if (existsSync(dbPath + suffix)) copyFileSync(dbPath + suffix, copy + suffix);
  const store = openStore(copy);
  return {
    ...store,
    close() {
      try {
        store.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
