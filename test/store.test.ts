import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "../src/daemon/store.js";
import type {
  AgentEvent,
  AutonomySetting,
  CalibrationPoint,
  Decision,
  DriftEvent,
  Rule,
  Task,
  UserSettings,
} from "../src/shared/schema.js";

// Fixtures. Only shapes from src/shared/schema.ts; no raw code or prompt text.

const event = (over: Partial<AgentEvent> = {}): AgentEvent => ({
  id: "evt-1",
  agent: "claude_code",
  kind: "pre_tool",
  sessionId: "sess-a",
  timestamp: "2026-01-01T00:00:00.000Z",
  cwd: "/work/app",
  repo: "app",
  tool: { name: "Bash", input: { command: "npm test" } },
  ...over,
});

const decision = (over: Partial<Decision> = {}): Decision => ({
  id: "dec-1",
  userId: "u1",
  timestamp: "2026-01-02T00:00:00.000Z",
  source: "live",
  agent: "claude_code",
  taskId: "task-1",
  type: "library_choice",
  context: { repo: "app", stack: ["node", "ts"], taskType: "feature", phase: "prototype", filesTouched: 3 },
  options: ["in-memory cache", "redis"],
  proposed: "redis",
  chosen: "in-memory cache",
  chosenBy: "user",
  signal: "correction",
  prediction: {
    choice: "redis",
    rawConfidence: 0.8,
    confidence: 0.7,
    ruleIds: ["rule-1"],
    rationale: "usually picks infra-light options",
  },
  correct: false,
  outcome: { status: "edited", checkedAt: "2026-01-03T00:00:00.000Z" },
  ...over,
});

const rule = (over: Partial<Rule> = {}): Rule => ({
  id: "rule-1",
  text: "no new dependencies without asking",
  decisionType: "library_choice",
  scope: { kind: "global" },
  conditions: ["allowed for well-known libraries"],
  timesSeen: 4,
  strength: "strong",
  lastSeen: "2026-01-05T00:00:00.000Z",
  sourceDecisionIds: ["dec-1"],
  confirmedByUser: true,
  active: true,
  ...over,
});

const task = (over: Partial<Task> = {}): Task => ({
  id: "task-1",
  sessionId: "sess-a",
  agent: "claude_code",
  goal: "add retry to the uploader",
  definitionOfDone: ["tests pass"],
  outOfScope: ["refactor the parser"],
  confirmedByUser: true,
  startedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const drift = (over: Partial<DriftEvent> = {}): DriftEvent => ({
  id: "drift-1",
  taskId: "task-1",
  sessionId: "sess-a",
  step: 3,
  score: 0.4,
  summary: "started editing unrelated auth module",
  action: "redirected",
  timestamp: "2026-01-01T00:10:00.000Z",
  ...over,
});

const calib = (over: Partial<CalibrationPoint> = {}): CalibrationPoint => ({
  decisionType: "library_choice",
  rawConfidence: 0.9,
  correct: true,
  timestamp: "2026-01-02T00:00:00.000Z",
  ...over,
});

const autonomy = (over: Partial<AutonomySetting> = {}): AutonomySetting => ({
  decisionType: "library_choice",
  mode: "shadow",
  liveAccuracy: 0.75,
  sampleSize: 20,
  ...over,
});

const settings = (over: Partial<UserSettings> = {}): UserSettings => ({
  userId: "u1",
  confidenceThreshold: 0.9,
  preferAskOverGuess: true,
  redLines: [
    { kind: "action", action: "force_push" },
    { kind: "path", glob: "migrations/**" },
  ],
  escalation: { desktop: true, slackWebhookUrl: "https://hooks.example.invalid/x" },
  shareAnonymousDecisions: false,
  includedRepos: ["app"],
  ...over,
});

describe("store round-trip (in-memory)", () => {
  let store: Store;

  beforeEach(() => {
    store = openStore(":memory:");
  });

  afterEach(() => {
    store.close();
  });

  it("round-trips events", () => {
    const e = event();
    store.insertEvent(e);
    expect(store.getEvent(e.id)).toEqual(e);
  });

  it("round-trips an event with optional fields absent", () => {
    const e: AgentEvent = { id: "evt-min", agent: "cursor", kind: "stop", sessionId: "s", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/x" };
    store.insertEvent(e);
    expect(store.getEvent("evt-min")).toEqual(e);
  });

  it("round-trips decisions", () => {
    const d = decision();
    store.upsertDecision(d);
    expect(store.getDecision(d.id)).toEqual(d);
  });

  it("round-trips a minimal decision with optional fields absent", () => {
    const d: Decision = {
      id: "dec-min",
      userId: "u1",
      timestamp: "2026-01-02T00:00:00.000Z",
      source: "history",
      type: "scope",
      context: { stack: [], phase: "unknown" },
      options: [],
      outcome: { status: "pending" },
    };
    store.upsertDecision(d);
    expect(store.getDecision("dec-min")).toEqual(d);
  });

  it("round-trips rules", () => {
    const r = rule();
    store.upsertRule(r);
    expect(store.listRules()).toEqual([r]);
  });

  it("round-trips rules with repo_phase scope", () => {
    const r = rule({
      id: "rule-rp",
      scope: { kind: "repo_phase", repo: "app", phase: "production" },
      strength: "repo_specific",
      conditions: undefined,
    });
    store.upsertRule(r);
    expect(store.listRules()).toEqual([r]);
  });

  it("round-trips tasks", () => {
    const t = task();
    store.upsertTask(t);
    expect(store.getTask(t.id)).toEqual(t);
  });

  it("round-trips tasks with endedAt", () => {
    const t = task({ id: "task-2", endedAt: "2026-01-01T01:00:00.000Z" });
    store.upsertTask(t);
    expect(store.getTask("task-2")).toEqual(t);
  });

  it("round-trips drift events", () => {
    const dr = drift();
    store.insertDriftEvent(dr);
    expect(store.listDriftEvents()).toEqual([dr]);
  });

  it("round-trips drift events with userVerdict", () => {
    const dr = drift({ id: "drift-2", userVerdict: "false_alarm" });
    store.insertDriftEvent(dr);
    expect(store.listDriftEvents({ taskId: "task-1" })).toEqual([dr]);
  });

  it("round-trips calibration points", () => {
    const p = calib();
    store.insertCalibrationPoint(p);
    expect(store.listCalibrationPoints()).toEqual([p]);
  });

  it("round-trips autonomy settings", () => {
    const a = autonomy();
    store.upsertAutonomy(a);
    expect(store.listAutonomy()).toEqual([a]);
  });

  it("round-trips autonomy settings without liveAccuracy", () => {
    const a = autonomy({ decisionType: "destructive", mode: "always_escalate", liveAccuracy: undefined, sampleSize: 0 });
    store.upsertAutonomy(a);
    expect(store.listAutonomy()).toEqual([a]);
  });

  it("round-trips user settings", () => {
    const s = settings();
    store.saveSettings(s);
    expect(store.getSettings("u1")).toEqual(s);
  });

  it("round-trips user settings without slackWebhookUrl", () => {
    const s = settings({ userId: "u2", escalation: { desktop: false } });
    store.saveSettings(s);
    expect(store.getSettings("u2")).toEqual(s);
  });
});

describe("ordering", () => {
  let store: Store;

  beforeEach(() => {
    store = openStore(":memory:");
  });

  afterEach(() => {
    store.close();
  });

  it("listEventsBySession orders by timestamp, then insertion order for ties", () => {
    store.insertEvent(event({ id: "e3", timestamp: "2026-01-01T00:00:03.000Z" }));
    store.insertEvent(event({ id: "e1", timestamp: "2026-01-01T00:00:01.000Z" }));
    store.insertEvent(event({ id: "e2a", timestamp: "2026-01-01T00:00:02.000Z" }));
    store.insertEvent(event({ id: "e2b", timestamp: "2026-01-01T00:00:02.000Z" }));
    store.insertEvent(event({ id: "other", sessionId: "sess-b", timestamp: "2026-01-01T00:00:00.500Z" }));

    expect(store.listEventsBySession("sess-a").map((e) => e.id)).toEqual(["e1", "e2a", "e2b", "e3"]);
    expect(store.listEventsBySession("sess-b").map((e) => e.id)).toEqual(["other"]);
    expect(store.listEventsBySession("missing")).toEqual([]);
  });

  it("listDecisions orders by timestamp then id", () => {
    store.upsertDecision(decision({ id: "d-late", timestamp: "2026-01-03T00:00:00.000Z" }));
    store.upsertDecision(decision({ id: "d-b", timestamp: "2026-01-01T00:00:00.000Z" }));
    store.upsertDecision(decision({ id: "d-a", timestamp: "2026-01-01T00:00:00.000Z" }));
    expect(store.listDecisions().map((d) => d.id)).toEqual(["d-a", "d-b", "d-late"]);
  });

  it("listDriftEvents orders by timestamp then step", () => {
    store.insertDriftEvent(drift({ id: "dr-2", step: 9, timestamp: "2026-01-01T00:10:00.000Z" }));
    store.insertDriftEvent(drift({ id: "dr-1", step: 2, timestamp: "2026-01-01T00:20:00.000Z" }));
    store.insertDriftEvent(drift({ id: "dr-0", step: 1, timestamp: "2026-01-01T00:10:00.000Z" }));
    expect(store.listDriftEvents().map((d) => d.id)).toEqual(["dr-0", "dr-2", "dr-1"]);
  });

  it("listDriftEvents by task orders by step", () => {
    store.insertDriftEvent(drift({ id: "x-late", step: 7, timestamp: "2026-01-01T00:00:00.000Z" }));
    store.insertDriftEvent(drift({ id: "x-early", step: 1, timestamp: "2026-01-02T00:00:00.000Z" }));
    expect(store.listDriftEvents({ taskId: "task-1" }).map((d) => d.id)).toEqual(["x-early", "x-late"]);
  });

  it("listCalibrationPoints returns insertion order", () => {
    store.insertCalibrationPoint(calib({ rawConfidence: 0.1, timestamp: "2026-01-05T00:00:00.000Z" }));
    store.insertCalibrationPoint(calib({ rawConfidence: 0.2, timestamp: "2026-01-01T00:00:00.000Z" }));
    expect(store.listCalibrationPoints().map((p) => p.rawConfidence)).toEqual([0.1, 0.2]);
  });

  it("listAutonomy orders by decisionType", () => {
    store.upsertAutonomy(autonomy({ decisionType: "scope" }));
    store.upsertAutonomy(autonomy({ decisionType: "destructive" }));
    store.upsertAutonomy(autonomy({ decisionType: "library_choice" }));
    expect(store.listAutonomy().map((a) => a.decisionType)).toEqual(["destructive", "library_choice", "scope"]);
  });

  it("listRules orders by lastSeen descending", () => {
    store.upsertRule(rule({ id: "r-old", lastSeen: "2026-01-01T00:00:00.000Z" }));
    store.upsertRule(rule({ id: "r-new", lastSeen: "2026-02-01T00:00:00.000Z" }));
    expect(store.listRules().map((r) => r.id)).toEqual(["r-new", "r-old"]);
  });
});

describe("filters", () => {
  let store: Store;

  beforeEach(() => {
    store = openStore(":memory:");
  });

  afterEach(() => {
    store.close();
  });

  it("listDecisions filters by type", () => {
    store.upsertDecision(decision({ id: "d1", type: "library_choice" }));
    store.upsertDecision(decision({ id: "d2", type: "scope" }));
    store.upsertDecision(decision({ id: "d3", type: "library_choice" }));
    expect(store.listDecisions({ type: "library_choice" }).map((d) => d.id)).toEqual(["d1", "d3"]);
    expect(store.listDecisions({ type: "destructive" })).toEqual([]);
  });

  it("listDecisions filters by taskId", () => {
    store.upsertDecision(decision({ id: "d1", taskId: "t-a" }));
    store.upsertDecision(decision({ id: "d2", taskId: "t-b" }));
    store.upsertDecision(decision({ id: "d3", taskId: undefined }));
    expect(store.listDecisions({ taskId: "t-a" }).map((d) => d.id)).toEqual(["d1"]);
  });

  it("listDecisions combines type and taskId filters", () => {
    store.upsertDecision(decision({ id: "d1", type: "scope", taskId: "t-a" }));
    store.upsertDecision(decision({ id: "d2", type: "library_choice", taskId: "t-a" }));
    store.upsertDecision(decision({ id: "d3", type: "scope", taskId: "t-b" }));
    expect(store.listDecisions({ type: "scope", taskId: "t-a" }).map((d) => d.id)).toEqual(["d1"]);
  });

  it("listDecisions respects limit after ordering", () => {
    store.upsertDecision(decision({ id: "d3", timestamp: "2026-01-03T00:00:00.000Z" }));
    store.upsertDecision(decision({ id: "d1", timestamp: "2026-01-01T00:00:00.000Z" }));
    store.upsertDecision(decision({ id: "d2", timestamp: "2026-01-02T00:00:00.000Z" }));
    expect(store.listDecisions({ limit: 2 }).map((d) => d.id)).toEqual(["d1", "d2"]);
  });

  it("listRules activeOnly excludes inactive rules", () => {
    store.upsertRule(rule({ id: "on", active: true }));
    store.upsertRule(rule({ id: "off", active: false }));
    expect(store.listRules({ activeOnly: true }).map((r) => r.id)).toEqual(["on"]);
    expect(store.listRules().map((r) => r.id).sort()).toEqual(["off", "on"]);
    expect(store.listRules({ activeOnly: false }).map((r) => r.id).sort()).toEqual(["off", "on"]);
  });

  it("listDriftEvents filters by taskId", () => {
    store.insertDriftEvent(drift({ id: "a", taskId: "task-1" }));
    store.insertDriftEvent(drift({ id: "b", taskId: "task-2" }));
    expect(store.listDriftEvents({ taskId: "task-2" }).map((d) => d.id)).toEqual(["b"]);
  });

  it("listDriftEvents filters by sessionId", () => {
    store.insertDriftEvent(drift({ id: "a", sessionId: "sess-a" }));
    store.insertDriftEvent(drift({ id: "b", sessionId: "sess-b" }));
    expect(store.listDriftEvents({ sessionId: "sess-b" }).map((d) => d.id)).toEqual(["b"]);
  });

  it("listDriftEvents filters by both taskId and sessionId", () => {
    store.insertDriftEvent(drift({ id: "a", taskId: "task-1", sessionId: "sess-a" }));
    store.insertDriftEvent(drift({ id: "b", taskId: "task-1", sessionId: "sess-b" }));
    store.insertDriftEvent(drift({ id: "c", taskId: "task-2", sessionId: "sess-a" }));
    expect(store.listDriftEvents({ taskId: "task-1", sessionId: "sess-b" }).map((d) => d.id)).toEqual(["b"]);
  });

  it("listCalibrationPoints filters by decisionType", () => {
    store.insertCalibrationPoint(calib({ decisionType: "library_choice" }));
    store.insertCalibrationPoint(calib({ decisionType: "scope", rawConfidence: 0.3 }));
    const scoped = store.listCalibrationPoints("scope");
    expect(scoped).toEqual([calib({ decisionType: "scope", rawConfidence: 0.3 })]);
  });
});

describe("upserts and replacement", () => {
  let store: Store;

  beforeEach(() => {
    store = openStore(":memory:");
  });

  afterEach(() => {
    store.close();
  });

  it("upsertDecision overwrites an existing id", () => {
    store.upsertDecision(decision({ id: "d1", chosen: undefined, outcome: { status: "pending" } }));
    const updated = decision({ id: "d1", chosen: "redis", correct: true, outcome: { status: "kept" } });
    store.upsertDecision(updated);
    expect(store.getDecision("d1")).toEqual(updated);
    expect(store.listDecisions()).toHaveLength(1);
  });

  it("upsertDecision moves a decision to a new task and updates the taskId filter", () => {
    store.upsertDecision(decision({ id: "d1", taskId: "t-a" }));
    store.upsertDecision(decision({ id: "d1", taskId: "t-b" }));
    expect(store.listDecisions({ taskId: "t-a" })).toEqual([]);
    expect(store.listDecisions({ taskId: "t-b" }).map((d) => d.id)).toEqual(["d1"]);
  });

  it("upsertRule overwrites an existing id, including active flag and lastSeen", () => {
    store.upsertRule(rule({ id: "r1", active: true, lastSeen: "2026-01-01T00:00:00.000Z" }));
    const updated = rule({ id: "r1", active: false, timesSeen: 9, lastSeen: "2026-03-01T00:00:00.000Z" });
    store.upsertRule(updated);
    expect(store.listRules()).toEqual([updated]);
    expect(store.listRules({ activeOnly: true })).toEqual([]);
  });

  it("upsertTask overwrites an existing id", () => {
    store.upsertTask(task({ id: "t1", goal: "first" }));
    const updated = task({ id: "t1", goal: "second", endedAt: "2026-01-01T02:00:00.000Z" });
    store.upsertTask(updated);
    expect(store.getTask("t1")).toEqual(updated);
  });

  it("upsertAutonomy overwrites by decisionType", () => {
    store.upsertAutonomy(autonomy({ mode: "shadow", sampleSize: 5 }));
    const updated = autonomy({ mode: "auto", sampleSize: 50 });
    store.upsertAutonomy(updated);
    expect(store.listAutonomy()).toEqual([updated]);
  });

  it("saveSettings overwrites by userId", () => {
    store.saveSettings(settings({ confidenceThreshold: 0.5 }));
    const updated = settings({ confidenceThreshold: 0.95, includedRepos: [] });
    store.saveSettings(updated);
    expect(store.getSettings("u1")).toEqual(updated);
  });

  it("insertEvent with a repeated id replaces the earlier event", () => {
    store.insertEvent(event({ id: "same", kind: "pre_tool" }));
    const replacement = event({ id: "same", kind: "post_tool", timestamp: "2026-01-01T00:00:09.000Z" });
    store.insertEvent(replacement);
    expect(store.getEvent("same")).toEqual(replacement);
    expect(store.listEventsBySession("sess-a")).toEqual([replacement]);
  });

  it("insertDriftEvent with a repeated id replaces the earlier event", () => {
    store.insertDriftEvent(drift({ id: "dup", score: 0.1 }));
    const replacement = drift({ id: "dup", score: 0.9 });
    store.insertDriftEvent(replacement);
    expect(store.listDriftEvents()).toEqual([replacement]);
  });
});

describe("missing ids", () => {
  let store: Store;

  beforeEach(() => {
    store = openStore(":memory:");
  });

  afterEach(() => {
    store.close();
  });

  it("getEvent returns undefined for a missing id", () => {
    expect(store.getEvent("nope")).toBeUndefined();
  });

  it("getDecision returns undefined for a missing id", () => {
    expect(store.getDecision("nope")).toBeUndefined();
  });

  it("getTask returns undefined for a missing id", () => {
    expect(store.getTask("nope")).toBeUndefined();
  });

  it("getSettings returns undefined for a missing userId", () => {
    expect(store.getSettings("nobody")).toBeUndefined();
  });

  it("getSettings with no userId on an empty store is undefined", () => {
    expect(store.getSettings()).toBeUndefined();
  });

  it("listRules, listDecisions, listCalibrationPoints, listAutonomy return empty arrays on an empty store", () => {
    expect(store.listRules()).toEqual([]);
    expect(store.listDecisions()).toEqual([]);
    expect(store.listCalibrationPoints()).toEqual([]);
    expect(store.listAutonomy()).toEqual([]);
    expect(store.listDriftEvents()).toEqual([]);
  });
});

describe("getSettings without userId", () => {
  it("returns the first saved settings row when no userId is given", () => {
    const store = openStore(":memory:");
    store.saveSettings(settings({ userId: "first" }));
    store.saveSettings(settings({ userId: "second" }));
    expect(store.getSettings()).toEqual(settings({ userId: "first" }));
    store.close();
  });
});

describe("file-backed store", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "personify-store-test-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates the database file with mode 0o600", () => {
    const path = join(dir, "personify.db");
    const store = openStore(path);
    store.close();
    expect(existsSync(path)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("persists data across close and reopen", () => {
    const path = join(dir, "persist.db");

    const first = openStore(path);
    const e = event({ id: "persisted-evt" });
    const d = decision({ id: "persisted-dec" });
    const r = rule({ id: "persisted-rule" });
    const t = task({ id: "persisted-task" });
    const dr = drift({ id: "persisted-drift" });
    const p = calib();
    const a = autonomy();
    const s = settings({ userId: "persisted-user" });
    first.insertEvent(e);
    first.upsertDecision(d);
    first.upsertRule(r);
    first.upsertTask(t);
    first.insertDriftEvent(dr);
    first.insertCalibrationPoint(p);
    first.upsertAutonomy(a);
    first.saveSettings(s);
    first.close();

    const second = openStore(path);
    expect(second.getEvent(e.id)).toEqual(e);
    expect(second.getDecision(d.id)).toEqual(d);
    expect(second.listRules()).toEqual([r]);
    expect(second.getTask(t.id)).toEqual(t);
    expect(second.listDriftEvents()).toEqual([dr]);
    expect(second.listCalibrationPoints()).toEqual([p]);
    expect(second.listAutonomy()).toEqual([a]);
    expect(second.getSettings(s.userId)).toEqual(s);
    second.close();
  });

  it("reopening an existing file keeps the 0o600 mode", () => {
    const path = join(dir, "mode.db");
    openStore(path).close();
    openStore(path).close();
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});
