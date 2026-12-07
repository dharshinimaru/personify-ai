/**
 * `personify init`: the onboarding flow. Orchestrates steps 1-7.
 *
 * Product rule: onboarding makes NO accuracy claims. Prediction quality is unproven, so the
 * flow reports only what was found and learned, then starts in SHADOW mode.
 */
import { createAuditLog } from "../ingest/privacy/audit.js";
import type { LlmClient } from "../engine/llm.js";
import { openStore, type Store } from "../daemon/store.js";
import type { AutonomySetting, DecisionType, RedLine, UserSettings } from "../shared/schema.js";
import { localModelStep, type Probe } from "./localModel.js";
import { consentStep } from "./consent.js";
import { connectStep, type ConnectResult } from "./connect.js";
import { realDaemon, type DaemonControl } from "./daemonControl.js";
import { detect, renderDetection } from "./detect.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";
import { redLinesStep, withCredentialLine } from "./redlines.js";
import { pushbackPatterns, renderPushback, reviewRules } from "./review.js";
import { persistLearned, renderScan, scan } from "./scan.js";
import type { LoginItemDeps } from "./loginItem.js";
import { proposeTrust, readAgentPermissions } from "./agentSettings.js";
import { trustStep } from "./trustCmd.js";
import { loadHistory } from "./history.js";
import { saveNeverRules } from "../daemon/agentRules.js";
import { renderReplay, replayHistory, type ReplayResult } from "./replay.js";
import { OllamaScoringEngine, type ScoringEngine } from "../daemon/localScoring.js";

export const USER_ID = "local";

export const DECISION_TYPES: DecisionType[] = [
  "library_choice",
  "scope",
  "file_placement",
  "ask_or_proceed",
  "destructive",
  "done_ness",
];

export interface InitDeps {
  io: Prompter;
  env: CliEnv;
  daemon?: DaemonControl;
  /** Overrides the local model step (tests). Returns undefined when no model is available. */
  llm?: () => LlmClient | undefined;
  openStore?: (path: string) => Store;
  pathVar?: string;
  /** Looks for a local model (default: asks the local server what it has). */
  probe?: Probe;
  /** Overrides the history replay (tests). Default: replay with the local model, if one is ready. */
  /** launchctl access for "start at login". Omit to skip the step (tests); the CLI passes the real one. */
  loginItem?: LoginItemDeps;
  replay?: (store: Store) => Promise<ReplayResult | undefined>;
}

export interface InitResult {
  completed: boolean;
  connect?: ConnectResult;
  rules: number;
  decisions: number;
  includedRepos: string[];
}

export function buildSettings(existing: UserSettings | undefined, redLines: RedLine[], includedRepos: string[]): UserSettings {
  return {
    userId: USER_ID,
    confidenceThreshold: existing?.confidenceThreshold ?? 0.9,
    preferAskOverGuess: existing?.preferAskOverGuess ?? true,
    redLines: withCredentialLine(redLines), // locked: can't be dropped, even by a re-run
    escalation: existing?.escalation ?? { desktop: true },
    shareAnonymousDecisions: existing?.shareAnonymousDecisions ?? false,
    includedRepos,
  };
}

/** Sets every decision type to shadow, without overriding a mode already chosen. */
export function ensureShadowMode(store: Store): void {
  const have = new Set(store.listAutonomy().map((a) => a.decisionType));
  for (const decisionType of DECISION_TYPES) {
    if (have.has(decisionType)) continue;
    const a: AutonomySetting = { decisionType, mode: "shadow", sampleSize: 0 };
    store.upsertAutonomy(a);
  }
}

export function doneScreen(connect: ConnectResult | undefined): string[] {
  const connected = connect?.connected.length ?? 0;
  return [
    "Step 7/7  Done",
    "",
    "  Mode: SHADOW",
    ...(connected > 0
      ? [
          "  ACTIVE: injects your goal, rules and red lines at session start; asks agents to verify once before finishing; holds red-line actions for your approval.",
          "  SHADOW: predicts your decisions and records them, but never answers for you.",
        ]
      : ["  Personify has learned your rules but is not connected to any agent yet.", "  Run `personify init` again to connect when you're ready."]),
    "",
    "  personify status       what it has learned and what it's doing",
    "  personify inbox        decisions made for you, escalations, drift caught",
    "  personify forget       delete one rule, or `forget --all` to wipe everything",
    "  personify disconnect   remove the hooks (your data stays until you forget it)",
  ];
}

async function defaultReplay(store: Store, env: CliEnv, llm: LlmClient | undefined, io: Prompter): Promise<ReplayResult | undefined> {
  if (!llm) return undefined; // no local model: nothing to score with (the scan already said so)
  io.print("Replaying your past permission prompts (the newest third, scored by the local model)...");
  try {
    const engine: ScoringEngine = new OllamaScoringEngine(llm);
    return await replayHistory({ store, dir: env.personifyDir, engine });
  } catch {
    io.print("  Replay skipped: something went wrong. `personify replay` tries again.");
    return undefined;
  }
}

export async function runInit(deps: InitDeps): Promise<InitResult> {
  const { io, env } = deps;
  const daemon = deps.daemon ?? realDaemon;
  const empty: InitResult = { completed: false, rules: 0, decisions: 0, includedRepos: [] };

  io.print("personify init");
  io.print();

  // 1. Detect
  const detection = await detect(env);
  for (const l of renderDetection(detection, env)) io.print(l);
  const anyAgent = Object.values(detection.agents).some(Boolean);
  if (!anyAgent) {
    io.print();
    io.print("  No supported agent found (Claude Code, Cursor, Codex). Install one, then run `personify init` again.");
    return empty;
  }
  io.print();

  // 2. Consent + repos (the audit log is only created once something is actually read)
  const audit = createAuditLog({ path: env.auditPath });
  const consent = await consentStep(io, detection.repos, env);
  if (!consent.consented) return empty;
  io.print();

  // 3. Scan
  io.print("Step 3/7  Learn from your history");
  let llm: LlmClient | undefined;
  if (consent.includedRepos.length > 0) {
    llm = deps.llm ? deps.llm() : await localModelStep(io, env, deps.probe);
    if (!deps.llm) io.print();
  }
  const scanned = await scan({ env, audit, detection, includedRepos: consent.includedRepos, ...(llm ? { llm } : {}) });
  for (const l of renderScan(scanned)) io.print(l);
  io.print();

  // 4. Review rules + pushback
  io.print("Step 4/7  What I learned");
  for (const l of renderPushback(pushbackPatterns(scanned.decisions))) io.print(l);
  io.print();
  const rules = await reviewRules(io, scanned.rules);
  io.print();

  const store = (deps.openStore ?? openStore)(env.dbPath);
  try {
    persistLearned(store, scanned.decisions, rules);

    // 5. Red lines
    const redLines = await redLinesStep(io);
    store.saveSettings(buildSettings(store.getSettings(USER_ID), redLines, consent.includedRepos));
    ensureShadowMode(store);
    io.print();

    // 5a. One dial per category, pre-filled from your agent settings and how you run your sessions
    const perms = readAgentPermissions(env, consent.includedRepos, audit);
    saveNeverRules(store, perms.never);
    const history = await loadHistory(env, consent.includedRepos).catch(() => []);
    await trustStep(io, store, proposeTrust(perms, history));
    io.print();

    // 5b. Replay history through the local decider (calibration and promotion numbers from day one)
    const replayed = deps.replay ? await deps.replay(store) : await defaultReplay(store, env, llm, io);
    if (replayed) for (const l of renderReplay(replayed)) io.print(l);
    io.print();

    // 6. Connect
    const connect = await connectStep(io, env, { claude_code: detection.agents.claudeCode, cursor: detection.agents.cursor, codex: detection.agents.codex }, daemon, deps.pathVar, deps.loginItem);
    io.print();

    // 7. Done
    for (const l of doneScreen(connect)) io.print(l);
    return { completed: true, connect, rules: rules.length, decisions: scanned.decisions.length, includedRepos: consent.includedRepos };
  } finally {
    store.close();
  }
}
