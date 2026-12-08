/**
 * `personify init`: the onboarding flow, in 5 steps. `--yes` takes the recommended choice at each.
 *
 * Product rule: onboarding makes NO accuracy claims. Prediction quality is unproven, so the
 * flow reports only counts from the user's own history, then starts by only watching.
 */
import { createAuditLog } from "../ingest/privacy/audit.js";
import type { LlmClient } from "../engine/llm.js";
import { saveLocalLlmConfig, type LocalLlmConfig } from "../engine/localLlm.js";
import { openStore, type Store } from "../daemon/store.js";
import type { AutonomySetting, Decision, DecisionType, RedLine, Rule, UserSettings } from "../shared/schema.js";
import { consentStep } from "./consent.js";
import { connectStep, type ConnectResult } from "./connect.js";
import { realDaemon, type DaemonControl } from "./daemonControl.js";
import { detect, renderDetection } from "./detect.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";
import { redLinesStep, withCredentialLine } from "./redlines.js";
import { persistLearned, scan } from "./scan.js";
import type { LoginItemDeps } from "./loginItem.js";
import { proposeTrust, readAgentPermissions } from "./agentSettings.js";
import { applyTrust } from "./trustCmd.js";
import { loadHistory } from "./history.js";
import { saveNeverRules } from "../daemon/agentRules.js";
import { replayHistory, type ReplayResult } from "./replay.js";
import { memoEngine } from "./replayCmd.js";
import { OllamaScoringEngine } from "../daemon/localScoring.js";
import { modelCheck, nodeCheck, realChecks, type SystemChecks } from "./prereqs.js";
import { saveWorkHistory } from "./workHistory.js";
import { seedV3 } from "../v3/seed.js";
import { leadType, neededSentence } from "./progress.js";
import { AGENT_LABEL } from "./hooksState.js";
import { autoName, readRecords, wouldAnswer, type PermissionRecord } from "../daemon/autoAnswer.js";
import { signalBreakdown } from "../ingest/decisions.js";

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
  /** Take the recommended choice at every question. */
  yes?: boolean;
  /** Node, Ollama and model checks (tests). */
  checks?: SystemChecks;
  /** Overrides the model check (tests). Returns undefined when no model is available. */
  llm?: () => LlmClient | undefined;
  openStore?: (path: string) => Store;
  pathVar?: string;
  /** launchctl access for "start at login". Omit to skip the step (tests); the CLI passes the real one. */
  loginItem?: LoginItemDeps;
  /** The optional quiz in step 3. Omit to skip it (tests); the CLI passes the real one. */
  quiz?: (store: Store, includedRepos: string[]) => Promise<void>;
  /** The optional MCP question after connecting. Omit to skip it (tests); the CLI passes the real one. */
  mcp?: (agents: Partial<Record<"claude_code" | "cursor" | "codex", boolean>>) => Promise<void>;
  /** Overrides the history replay (tests). Default: replay with the local model. */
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

export interface DoneInfo {
  connect: ConnectResult | undefined;
  /** "It needs about N more ..." (cli/progress.ts). */
  needed: string;
  /** What `personify auto on` takes (cli/progress.ts leadType). */
  name?: string;
}

export function doneScreen({ connect, needed, name = "ask_or_proceed" }: DoneInfo): string[] {
  const connected = connect?.connected ?? [];
  if (connected.length === 0) {
    return [
      "Personify has learned from your history, but is not connected to any agent, so it is not watching yet.",
      "",
      "  Connect when you're ready:   personify init",
      "  See what it learned:         personify rules",
    ];
  }
  const names = connected.map((a) => AGENT_LABEL[a]);
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : names[0]!;
  return [
    "You're set up. Personify is now watching.",
    "",
    "  Auto mode stops your agent from doing damage. Personify makes it do the work your way.",
    "",
    "  What happens now",
    `  · Use ${list} as usual. Answer prompts yourself.`,
    "  · At each step it asks its model of you what you'd want: it steers the agent, holds your red lines, and keeps score.",
    "  · See every call it made: personify log. Tell it where it was wrong: personify review.",
    `  · ${needed}`,
    "  · You'll get a notification when it's ready. Then run:",
    `      personify auto on ${name}`,
    ...(connected.some((a) => a !== "claude_code")
      ? ["  · Cursor and Codex prompts are scored the same way. Each agent earns its own trust."]
      : []),
    ...(connect?.daemon === "failed" ? ["", "  The background service did not start, so nothing is watched yet. Run `personify init` again."] : []),
    "",
    "  Check progress anytime:   personify status",
    "  Undo everything:          personify disconnect",
  ];
}

/** "From N past decisions in M sessions: you approved X, refused Y, corrected Z." */
export function learnedSentence(decisions: Decision[], sessions: number): string {
  if (decisions.length === 0) return "No past decisions to learn from yet. Personify will learn as you work.";
  const b = signalBreakdown(decisions);
  const answered = b.answered + b.other;
  return `From ${decisions.length} past decision${decisions.length === 1 ? "" : "s"} in ${sessions} session${sessions === 1 ? "" : "s"}: you approved ${b.accepted + b.movedOn}, refused ${b.rejected + b.interrupted}, corrected ${b.corrected}${answered ? `, answered ${answered} question${answered === 1 ? "" : "s"}` : ""}.`;
}

export function ruleSentences(rules: Rule[]): string[] {
  if (rules.length === 0) return ["  No rules yet: it writes them from the times you say no or correct your agent."];
  return [
    "  Rules it learned:",
    ...rules.map((r) => {
      const where = r.scope.kind === "repo" || r.scope.kind === "repo_phase" ? ` (in ${r.scope.repo})` : "";
      return `    · ${r.text.replace(/\.$/, "")}${where}.`;
    }),
    "  Remove any of them later: `personify rules` shows each id, `personify forget <id>` deletes it.",
  ];
}

/** "On your last N prompts it would have answered A by itself and got W wrong." */
export function replaySentence(records: PermissionRecord[]): string {
  const replayed = records.filter((r) => r.source === "replay");
  if (replayed.length === 0) return "  Not enough past prompts to try it on yet. It starts with your next ones.";
  const answered = replayed.filter(wouldAnswer);
  const wrong = answered.filter((r) => r.outcome !== "accepted").length;
  return `  On your last ${replayed.length} prompts it would have answered ${answered.length} by itself and got ${wrong} wrong.`;
}

async function tryOnHistory(store: Store, env: CliEnv, llm: LlmClient | undefined, io: Prompter): Promise<void> {
  if (!llm) return;
  io.print("  Trying it on your recent prompts (this can take a few minutes)...");
  try {
    let shown = 0;
    await replayHistory({
      store,
      dir: env.personifyDir,
      engine: memoEngine(new OllamaScoringEngine(llm)),
      onProgress: (done, total) => {
        const quarter = total ? Math.floor((done / total) * 4) : 0;
        if (quarter > shown && quarter < 4) io.print(`    ${(shown = quarter) * 25}%`);
      },
    });
  } catch {
    io.print("  Skipped: something went wrong. `personify replay` tries again.");
  }
}

export async function runInit(deps: InitDeps): Promise<InitResult> {
  const { io, env } = deps;
  const yes = deps.yes === true;
  const daemon = deps.daemon ?? realDaemon;
  const checks = deps.checks ?? realChecks;
  const empty: InitResult = { completed: false, rules: 0, decisions: 0, includedRepos: [] };

  // 1. Prerequisites, and which agents are here (directory listings only)
  io.print("Step 1 of 5 · Check your setup");
  if (!nodeCheck(io, checks.nodeVersion)) return empty;
  const detection = await detect(env);
  for (const l of renderDetection(detection)) io.print(l);
  if (!Object.values(detection.agents).some(Boolean)) {
    io.print("  No supported agent found (Claude Code, Cursor, Codex). Install one, then run `personify init` again.");
    return empty;
  }
  let llm: LlmClient | undefined;
  let cfg: LocalLlmConfig | undefined;
  if (deps.llm) llm = deps.llm();
  else {
    const model = await modelCheck(io, env, checks, yes);
    if (!model) {
      io.print("  Setup stopped. Nothing was read or changed. Run `personify init` again when the model works.");
      return empty;
    }
    ({ llm, cfg } = model);
  }
  io.print();

  // 2. Consent + repos (the audit log is only created once something is actually read)
  const audit = createAuditLog({ path: env.auditPath });
  const consent = await consentStep(io, detection.repos, env, yes);
  if (!consent.consented) return empty;
  if (cfg) {
    try {
      saveLocalLlmConfig(cfg, { dir: env.personifyDir });
    } catch {
      /* settings not saved; this run still uses the model */
    }
  }
  io.print();

  // 3. What it learned
  io.print("Step 3 of 5 · What it learned");
  if (consent.includedRepos.length > 0) io.print("  Reading your history...");
  const scanned = await scan({ env, audit, detection, includedRepos: consent.includedRepos, ...(llm ? { llm } : {}) });
  io.print(`  ${learnedSentence(scanned.decisions, scanned.stats.sessionsWithDecisions)}`);
  for (const l of ruleSentences(scanned.rules)) io.print(l);
  if (scanned.rulesSkippedReason === "no_llm") io.print("  No model was ready, so it could not write rules from what you said. Run `personify init` again once it is.");

  const store = (deps.openStore ?? openStore)(env.dbPath);
  try {
    persistLearned(store, scanned.decisions, scanned.rules);
    ensureShadowMode(store);
    const existing = store.getSettings(USER_ID);
    store.saveSettings(buildSettings(existing, existing?.redLines ?? [], consent.includedRepos));
    // Past answers start the score (and calibration) on day one.
    if (deps.replay) await deps.replay(store);
    else await tryOnHistory(store, env, llm, io);
    io.print(replaySentence(readRecords(env.personifyDir)));
    // Optional, and never part of --yes: it only means something if you answer it yourself.
    if (deps.quiz && !yes && (await io.confirm("  Answer about 10 quick cases from your own work, to teach it faster (about 5 minutes)?"))) {
      await deps.quiz(store, consent.includedRepos);
    }
    io.print();

    // 4. Red lines
    const redLines = await redLinesStep(io, { ...(existing ? { current: existing.redLines } : {}), yes });
    store.saveSettings(buildSettings(store.getSettings(USER_ID), redLines, consent.includedRepos));
    // What your agent settings already allow or refuse. Only read when you chose something to read.
    if (consent.includedRepos.length > 0) {
      const perms = readAgentPermissions(env, consent.includedRepos, audit);
      saveNeverRules(store, perms.never);
      const history = await loadHistory(env, consent.includedRepos).catch(() => []);
      saveWorkHistory(store, history);
      seedV3(store, history);
      for (const l of await applyTrust(store, proposeTrust(perms, history))) io.print(l);
    }
    io.print();

    // 5. Connect
    const connect = await connectStep(io, env, { claude_code: detection.agents.claudeCode, cursor: detection.agents.cursor, codex: detection.agents.codex }, daemon, deps.pathVar, deps.loginItem, yes);
    io.print();
    if (deps.mcp && !yes) {
      await deps.mcp({ claude_code: detection.agents.claudeCode, cursor: detection.agents.cursor, codex: detection.agents.codex });
      io.print();
    }

    const lead = leadType(readRecords(env.personifyDir), store, DECISION_TYPES);
    const needed = !lead ? "You set every kind of prompt to always ask you (`personify trust` changes that)." : lead.status.ready ? "It is ready to help now." : neededSentence(lead.status, lead.gates);
    for (const l of doneScreen({ connect, needed, ...(lead ? { name: autoName(lead.type) } : {}) })) io.print(l);
    return { completed: true, connect, rules: scanned.rules.length, decisions: scanned.decisions.length, includedRepos: consent.includedRepos };
  } finally {
    store.close();
  }
}
