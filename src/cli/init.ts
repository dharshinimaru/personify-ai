/**
 * `personify init`: three steps, Enter takes the recommended choice, `--yes` takes it at every step.
 *
 * Product rule: onboarding makes NO accuracy claims about the future. It reports counts from the user's
 * own history, and then only learns.
 */
import { createAuditLog } from "../ingest/privacy/audit.js";
import type { LlmClient } from "../engine/llm.js";
import { saveLocalLlmConfig, type LocalLlmConfig } from "../engine/localLlm.js";
import { openStore, type Store } from "../daemon/store.js";
import type { AgentName, AutonomySetting, Decision, DecisionType, RedLine, Rule, UserSettings } from "../shared/schema.js";
import { existsSync } from "node:fs";
import { consentStep } from "./consent.js";
import { connectStep, uninstallFor, type ConnectResult } from "./connect.js";
import { realDaemon, type DaemonControl } from "./daemonControl.js";
import { detect } from "./detect.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";
import { redLinesStep, withCredentialLine } from "./redlines.js";
import { persistLearned, scan } from "./scan.js";
import { offerStatusLine } from "./statusLineCmd.js";
import { askShare } from "./shareCmd.js";
import { isForgotten } from "../engine/forgotten.js";
import { disableLoginItem, plistPathFor, type LoginItemDeps } from "./loginItem.js";
import { proposeTrust, readAgentPermissions } from "./agentSettings.js";
import { applyTrust } from "./trustCmd.js";
import { loadHistory } from "./history.js";
import { saveNeverRules } from "../daemon/agentRules.js";
import { replayHistory, type ReplayResult } from "./replay.js";
import { memoEngine } from "./replayCmd.js";
import { OllamaScoringEngine } from "../daemon/localScoring.js";
import { MIN_NODE, modelCheck, nodeCheck, realChecks, type SystemChecks } from "./prereqs.js";
import { saveWorkHistory } from "./workHistory.js";
import { seedV3 } from "../v3/seed.js";
import { hooksInstalled } from "./hooksState.js";
import { readRecords, wouldAnswer, type PermissionRecord } from "../daemon/autoAnswer.js";
import { orderRules } from "./review.js";
import { ruleGrantsPermission } from "../engine/doneCheck.js";
import { CONNECTED_KEY, connectedAgents } from "../ui/home.js";
import { kindRows } from "../ui/kinds.js";
import { plural } from "../ui/words.js";
import { signalBreakdown } from "../ingest/decisions.js";
import { autoOnEnabled } from "../v3/autonomy.js";
import { ensureInstalled } from "../ui/autoOn.js";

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
  /** launchctl access for "start at login". Omit to skip it (tests); the CLI passes the real one. */
  loginItem?: LoginItemDeps;
  /** Gives the agent the tool that asks what you'd do. Omit to skip it (tests); the CLI passes the real one. */
  mcp?: (agents: Partial<Record<AgentName, boolean>>) => Promise<void>;
  /** Overrides the history replay (tests). Default: replay with the local model. */
  replay?: (store: Store) => Promise<ReplayResult | undefined>;
  /** Registers a Ctrl-C handler; returns how to remove it. The CLI wires this to SIGINT. */
  onInterrupt?: (stop: () => Promise<void>) => () => void;
  /** Ends the process after Ctrl-C. */
  exit?: (code: number) => void;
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
  /** Something was already on from before. */
  on?: boolean;
  /** `settings auto-on` (default on). */
  autoOn?: boolean;
}

export function doneScreen({ connect, on = false, autoOn = true }: DoneInfo): string[] {
  if ((connect?.connected ?? []).length === 0) {
    return ["Nothing is connected yet, so it isn't learning from new work.", "  Connect when you're ready: personify init", "  See what it noticed:       personify rules"];
  }
  return [
    on ? "You're set. What you turned on stays on; everything else is still only learned." : "You're set. For the next few days it only learns: your agents work exactly as before.",
    ...(connect?.daemon === "failed" ? ["  The background service isn't running, so nothing is being learned yet. Run: personify init"] : []),
    ...(autoOn ? ["  Each kind turns on by itself once it has proven it matches you. You'll be told."] : []),
    '  Once a day: "Today: 41 calls. It agreed with you 39 times."',
    "  See it any time: personify",
  ];
}

const PUSH_WORDS: Record<DecisionType, string> = {
  done_ness: "unfinished work",
  scope: "scope",
  library_choice: "new dependencies",
  file_placement: "where files go",
  ask_or_proceed: "going ahead without asking",
  destructive: "risky actions",
};

/** "Learned from N decisions. You approve most actions. You push back most on: ..." */
export function learnedSentence(decisions: Decision[]): string {
  if (decisions.length === 0) return "No past decisions to learn from yet. It learns as you work.";
  const b = signalBreakdown(decisions);
  const yes = b.accepted + b.movedOn;
  const no = b.rejected + b.interrupted + b.corrected;
  const share = yes + no ? yes / (yes + no) : 0;
  const approve = yes + no === 0 ? "" : share >= 0.7 ? " You approve most actions." : share >= 0.4 ? " You approve about half of what's proposed." : " You often push back.";
  const against = new Map<DecisionType, number>();
  for (const d of decisions) {
    const pushed = d.chosen === "reject" || d.chosen === "interrupted" || (d.chosen !== "accept" && (d.signal === "correction" || d.signal === "revert" || d.signal === "edit"));
    if (pushed) against.set(d.type, (against.get(d.type) ?? 0) + 1);
  }
  const top = [...against].sort((x, y) => y[1] - x[1]).slice(0, 2).map(([t]) => PUSH_WORDS[t]);
  return `Learned from ${plural(decisions.length, "decision")}.${approve}${top.length ? ` You push back most on: ${top.join(", ")}.` : ""}`;
}

/** The three rules that matter most. The rest, and editing, are in `personify rules`. */
export function noticedLines(rules: Rule[]): string[] {
  const top = orderRules(rules.filter((r) => r.active && !ruleGrantsPermission(r))).slice(0, 3);
  if (!top.length) return [];
  return [
    "  What it noticed:",
    ...top.map((r) => {
      const where = r.scope.kind === "repo" || r.scope.kind === "repo_phase" ? ` (in ${r.scope.repo})` : "";
      return `    · ${r.text.replace(/\.$/, "")}${where}.`;
    }),
    "    Edit any time: personify rules",
  ];
}

/** "On your last N prompts it would have handled A and got W wrong." */
export function replaySentence(records: PermissionRecord[]): string | undefined {
  const replayed = records.filter((r) => r.source === "replay");
  if (replayed.length === 0) return undefined;
  const handled = replayed.filter(wouldAnswer);
  const wrong = handled.filter((r) => r.outcome !== "accepted").length;
  return `  On your last ${plural(replayed.length, "prompt")} it would have handled ${handled.length} and got ${wrong} wrong.`;
}

async function tryOnHistory(store: Store, env: CliEnv, llm: LlmClient | undefined, io: Prompter): Promise<void> {
  if (!llm) return;
  io.print("  Trying it on your recent prompts (this can take a few minutes)...");
  try {
    await replayHistory({ store, dir: env.personifyDir, engine: memoEngine(new OllamaScoringEngine(llm)) });
  } catch {
    io.print("  Skipped that: the local model stopped answering. Try again later: personify dev replay");
  }
}

export async function runInit(deps: InitDeps): Promise<InitResult> {
  const { io, env } = deps;
  const yes = deps.yes === true;
  const daemon = deps.daemon ?? realDaemon;
  const checks = deps.checks ?? realChecks;
  const empty: InitResult = { completed: false, rules: 0, decisions: 0, includedRepos: [] };

  // Ctrl-C: whatever this run had connected so far is taken out again.
  let undo: (() => Promise<void>) | undefined;
  let release = deps.onInterrupt?.(async () => {
    await undo?.();
    io.print("");
    io.print("Stopped. Nothing was connected; your agent settings are as they were.");
    deps.exit?.(130);
  });

  try {
    io.print("Personify learns how you make the small calls when coding, so your agent");
    io.print("does the work your way. Everything stays on this Mac: nothing is uploaded");
    io.print("unless you say yes to sharing; see exactly what's sent with");
    io.print("`personify share --preview`.");
    io.print();
    if (Number(checks.nodeVersion.split(".")[0]) < MIN_NODE && !nodeCheck(io, checks.nodeVersion)) return empty;
    const detection = await detect(env);
    const present = { claude_code: detection.agents.claudeCode, cursor: detection.agents.cursor, codex: detection.agents.codex };
    if (!Object.values(present).some(Boolean)) {
      io.print("No Claude Code, Cursor or Codex found on this Mac. Install one, then run: personify init");
      return empty;
    }
    // The local model writes the rules. Without it everything else still works.
    let llm: LlmClient | undefined;
    let cfg: LocalLlmConfig | undefined;
    if (deps.llm) llm = deps.llm();
    else {
      const model = await modelCheck(io, env, checks, yes, true);
      if (model) ({ llm, cfg } = model);
      else io.print("  Carrying on without it: it learns, but writes no rules yet. Fix it, then run: personify init");
      io.print();
    }

    // 1. Learn (the audit log is only created once something is actually read)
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
    if (consent.includedRepos.length > 0) io.print("  Reading your history...");
    const scanned = await scan({ env, audit, detection, includedRepos: consent.includedRepos, ...(llm ? { llm } : {}) });

    const store = (deps.openStore ?? openStore)(env.dbPath);
    try {
      // What you deleted before isn't learned again, and isn't counted as learned.
      scanned.rules = scanned.rules.filter((r) => !isForgotten(store, r));
      persistLearned(store, scanned.decisions, scanned.rules);
      ensureShadowMode(store);
      const existing = store.getSettings(USER_ID);
      store.saveSettings(buildSettings(existing, existing?.redLines ?? [], consent.includedRepos));
      // Past answers start the score on day one.
      if (deps.replay) await deps.replay(store);
      else await tryOnHistory(store, env, llm, io);
      io.print(`  ✓ ${learnedSentence(scanned.decisions)}`);
      if (scanned.rulesSkippedReason === "no_llm") io.print("  No local model, so no rules were written yet.");
      for (const l of noticedLines(scanned.rules)) io.print(l);
      const tried = replaySentence(readRecords(env.personifyDir));
      if (tried) io.print(tried);
      io.print();

      // 2. Red lines
      const redLines = await redLinesStep(io, { ...(existing ? { current: existing.redLines } : {}), yes });
      store.saveSettings(buildSettings(store.getSettings(USER_ID), redLines, consent.includedRepos));
      // What your agent settings already allow or refuse. Only read when you chose something to read.
      if (consent.includedRepos.length > 0) {
        const perms = readAgentPermissions(env, consent.includedRepos, audit);
        saveNeverRules(store, perms.never);
        const history = await loadHistory(env, consent.includedRepos).catch(() => []);
        saveWorkHistory(store, history);
        seedV3(store, history);
        if ((await applyTrust(store, proposeTrust(perms, history))).length) io.print("  Your agent settings are respected: what they ask about stays with you.");
      }
      io.print();

      // 3. Connect
      const before = hooksInstalled(env);
      const hadLogin = existsSync(plistPathFor(env));
      const wasUp = await daemon.isUp(env);
      undo = async () => {
        const now = hooksInstalled(env);
        for (const agent of Object.keys(now) as AgentName[]) if (now[agent] && !before[agent]) uninstallFor(env, agent);
        if (deps.loginItem && !hadLogin && existsSync(plistPathFor(env))) disableLoginItem(env, deps.loginItem);
        if (!wasUp) await daemon.stop(env);
      };
      const connect = await connectStep(io, env, present, daemon, deps.pathVar, deps.loginItem, yes);
      undo = undefined;
      if (connect.connected.includes("claude_code")) await offerStatusLine(io, env, yes);
      if (deps.mcp && connect.connected.includes("claude_code")) await deps.mcp({ claude_code: true });
      io.print();
      // The agents are connected and nothing is left to take back: Ctrl-C from here on just leaves.
      release?.();
      release = undefined;
      if (await askShare(io, env, { yes })) io.print();

      store.setKv(CONNECTED_KEY, JSON.stringify(connectedAgents(env)));
      const on = kindRows(store, env.personifyDir).some((r) => r.state === "On");
      if (connect.connected.length) ensureInstalled(store);
      for (const l of doneScreen({ connect, on, autoOn: autoOnEnabled(store) })) io.print(l);
      return { completed: true, connect, rules: scanned.rules.length, decisions: scanned.decisions.length, includedRepos: consent.includedRepos };
    } finally {
      store.close();
    }
  } finally {
    release?.();
  }
}
