/**
 * `personify status`: what it has learned and what it's doing. Read-only; never creates the DB.
 * No accuracy claims: prediction is unproven, so live agreement (if any exists) is shown with its
 * sample size and labelled early.
 */
import { sharingLine } from "./shareCmd.js";
import { existsSync } from "node:fs";
import { openSnapshotStore } from "../daemon/store.js";
import { tildify } from "../ingest/privacy/paths.js";
import { describeRedLine, withCredentialLine } from "./redlines.js";
import { DECISION_TYPES, USER_ID } from "./init.js";
import type { CliEnv } from "./env.js";
import { realDaemon, type DaemonControl } from "./daemonControl.js";
import { AGENT_LABEL, hooksInstalled } from "./hooksState.js";
import { progressBlock } from "./progressBlock.js";
import { behaviourStateLines } from "./behaviourLines.js";
import { otherAgentLines, workStateLine } from "./auto.js";
import { proofLines } from "./proof.js";
import { experimentResult, headline, NEEDED } from "../v3/experiment.js";
import { resolveLocalLlmConfig } from "../engine/localLlm.js";
import { startsAtLogin } from "./loginItem.js";
import { autoName, MAX_ECE, NEVER_AUTO, TYPE_LABEL, PROMOTION, promotionStatus, readRecords, type TypeStatus } from "../daemon/autoAnswer.js";

/** One kind of prompt that is still only watched: live prompts, past answers, how often it is right. */
export function progressLine(s: TypeStatus): string {
  const live = Math.min(s.liveShadow, PROMOTION.minLive);
  const labelled = Math.min(s.labelled, PROMOTION.minLabelled);
  const precision = s.precision === null ? "none yet" : `${Math.round(s.precision * 100)}% (${s.rightWhenActing} of ${s.wouldAct} it would have answered)`;
  return `${live} of ${PROMOTION.minLive} live prompts, ${labelled} of ${PROMOTION.minLabelled} answered prompts, right ${precision}`;
}

export async function statusLines(env: CliEnv, daemon: DaemonControl = realDaemon): Promise<string[]> {
  const hooks = hooksInstalled(env);
  const up = await daemon.isUp(env);
  const lines = ["personify status", ""];
  const connected = [
    "  Connected",
    ...Object.entries(hooks).map(([agent, on]) => `    ${AGENT_LABEL[agent as keyof typeof hooks].padEnd(12)} ${on ? "hooks installed" : "not connected"}`),
    `    Background   ${up ? `running on 127.0.0.1:${env.port}` : "not running (your agents work as usual)"}`,
  ];
  const login = startsAtLogin(env);
  connected.push(`    ${sharingLine(env)}  (\`personify share status\`)`);
  connected.push(`    Starts at login  ${login === "unsupported" ? "not supported on this system yet" : login}`);
  const model = resolveLocalLlmConfig({ dir: env.personifyDir });
  connected.push(`    Local model  ${model.model} at ${model.url} (\`personify model\` checks it)`);

  if (!existsSync(env.dbPath)) {
    lines.splice(1, 0, `Not enough sessions yet (0 of ${NEEDED.sessions} in each arm)`);
    lines.push("  Nothing learned yet. Run `personify init`.", "", ...connected);
    return lines;
  }
  const store = openSnapshotStore(env.dbPath);
  try {
    lines.splice(1, 0, headline(experimentResult(store)));
    const settings = store.getSettings(USER_ID);
    const rules = store.listRules({ activeOnly: true });
    // Records the daemon keeps to score its own guesses are not decisions you made or were asked.
    const decisions = store.listDecisions().filter((d) => d.chosenBy !== "model_shadow");
    const autonomy = new Map(store.listAutonomy().map((a) => [a.decisionType, a]));
    const records = readRecords(env.personifyDir);

    lines.push(...progressBlock(env.personifyDir, store, DECISION_TYPES));
    lines.push("", ...proofLines(store));
    const watched = Object.values(hooks).some(Boolean);
    if (!watched) lines.push("", "  No agent is connected, so nothing is being watched. Run `personify init`.");
    else if (!up) lines.push("", "  Personify isn't running, so nothing is being watched. Run `personify init` to start it.");
    for (const type of DECISION_TYPES) {
      if (autonomy.get(type)?.mode !== "auto") continue;
      const s = promotionStatus(records, type);
      if (s.ece !== null && s.labelled >= PROMOTION.minLabelled && s.ece >= MAX_ECE) {
        lines.push("", `  Warning: ${TYPE_LABEL[type]} is on, but how sure it says it is no longer matches how often it is right`);
        lines.push(`  (calibration error ${s.ece.toFixed(3)}, needs under ${MAX_ECE}). It stays on. To go back to asking you: personify auto off ${autoName(type)}`);
      }
    }

    lines.push("", "Details", "", ...connected);
    lines.push("", "  Learned");
    const by = (s: string): number => rules.filter((r) => r.strength === s).length;
    lines.push(`    ${rules.length} rule${rules.length === 1 ? "" : "s"}: ${by("strong")} strong, ${by("repo_specific")} repo-specific, ${by("weak")} weak`);
    lines.push(`    ${decisions.length} decision record${decisions.length === 1 ? "" : "s"} from ${settings?.includedRepos.length ?? 0} included repo(s)`);

    lines.push("", "  Each kind of permission prompt");
    for (const type of DECISION_TYPES) {
      const a = autonomy.get(type);
      const n = decisions.filter((d) => d.type === type).length;
      const mode = a?.mode === "auto" ? "ON" : a?.mode === "always_escalate" ? "ASKS YOU" : "WATCHING";
      let extra = "";
      if (a && a.sampleSize > 0 && a.liveAccuracy !== undefined) {
        extra = `  live agreement ${Math.round(a.liveAccuracy * 100)}% over ${a.sampleSize} check${a.sampleSize === 1 ? "" : "s"} (early, not validated)`;
      }
      lines.push(`    ${(TYPE_LABEL[type] ?? type).padEnd(29)} ${mode.padEnd(9)} ${String(n).padStart(4)} decisions${extra}`);
      if (a?.mode !== "auto") {
        lines.push(`      ${NEVER_AUTO.has(type) ? "always asks you" : `so far: ${progressLine(promotionStatus(records, type))}`}`);
      }
    }

    lines.push(...otherAgentLines(env, store));

    lines.push("", "  Deciding as you (Claude Code only; nothing happens until you turn one on)", ...behaviourStateLines(store), workStateLine(store));

    lines.push("", "  Red lines");
    lines.push("    " + withCredentialLine(settings?.redLines ?? []).map(describeRedLine).join(", "));
    lines.push("", `  Data: ${tildify(env.personifyDir, env.home)} (local only). Audit log: ${tildify(env.auditPath, env.home)}`);
  } finally {
    store.close();
  }
  return lines;
}
