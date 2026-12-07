/**
 * `personify status`: what it has learned and what it's doing. Read-only; never creates the DB.
 * No accuracy claims: prediction is unproven, so live agreement (if any exists) is shown with its
 * sample size and labelled early.
 */
import { existsSync } from "node:fs";
import { openSnapshotStore } from "../daemon/store.js";
import { tildify } from "../ingest/privacy/paths.js";
import { describeRedLine, withCredentialLine } from "./redlines.js";
import { DECISION_TYPES, USER_ID } from "./init.js";
import type { CliEnv } from "./env.js";
import { realDaemon, type DaemonControl } from "./daemonControl.js";
import { AGENT_LABEL, hooksInstalled } from "./hooksState.js";
import { trustLevel } from "../daemon/trust.js";
import { behaviourStateLines } from "./behaviourLines.js";
import { resolveLocalLlmConfig } from "../engine/localLlm.js";
import { startsAtLogin } from "./loginItem.js";
import { autoName, MAX_ECE, NEVER_AUTO, TYPE_LABEL, PROMOTION, allStatuses, promotionStatus, readRecords, readyLine, type TypeStatus } from "../daemon/autoAnswer.js";

/** Progress toward promotion for a type still in shadow: live prompts, labelled records, precision so far. */
export function progressLine(s: TypeStatus): string {
  const live = Math.min(s.liveShadow, PROMOTION.minLive);
  const labelled = Math.min(s.labelled, PROMOTION.minLabelled);
  const precision = s.precision === null ? "none yet" : `${Math.round(s.precision * 100)}% (${s.rightWhenActing} of ${s.wouldAct} when it would act)`;
  return `${live} of ${PROMOTION.minLive} live prompts answered, ${labelled} of ${PROMOTION.minLabelled} labelled records, precision ${precision}`;
}

export async function statusLines(env: CliEnv, daemon: DaemonControl = realDaemon): Promise<string[]> {
  const hooks = hooksInstalled(env);
  const up = await daemon.isUp(env);
  const lines = ["personify status", ""];
  lines.push("  Connected");
  for (const [agent, on] of Object.entries(hooks)) lines.push(`    ${AGENT_LABEL[agent as keyof typeof hooks].padEnd(12)} ${on ? "hooks installed" : "not connected"}`);
  lines.push(`    Daemon       ${up ? `running on 127.0.0.1:${env.port}` : "not running (hooks fail open)"}`);
  const login = startsAtLogin(env);
  lines.push(`    Starts at login  ${login === "unsupported" ? "not supported on this system yet" : login}`);
  const model = resolveLocalLlmConfig({ dir: env.personifyDir });
  lines.push(`    Local model  ${model.model} at ${model.url} (\`personify model\` checks it)`);

  if (!existsSync(env.dbPath)) {
    lines.push("", "  Nothing learned yet. Run `personify init`.");
    return lines;
  }
  const store = openSnapshotStore(env.dbPath);
  try {
    const settings = store.getSettings(USER_ID);
    const rules = store.listRules({ activeOnly: true });
    // Shadow-log records ("shadow:<event>") are detector telemetry, not decisions you made or were asked.
    const decisions = store.listDecisions().filter((d) => d.chosenBy !== "model_shadow");
    const autonomy = new Map(store.listAutonomy().map((a) => [a.decisionType, a]));

    lines.push("", "  Learned");
    const by = (s: string): number => rules.filter((r) => r.strength === s).length;
    lines.push(`    ${rules.length} rule${rules.length === 1 ? "" : "s"}: ${by("strong")} strong, ${by("repo_specific")} repo-specific, ${by("weak")} weak`);
    lines.push(`    ${decisions.length} decision record${decisions.length === 1 ? "" : "s"} from ${settings?.includedRepos.length ?? 0} included repo(s)`);

    const records = readRecords(env.personifyDir);
    lines.push("", "  Mode per decision type");
    for (const type of DECISION_TYPES) {
      const a = autonomy.get(type);
      const n = decisions.filter((d) => d.type === type).length;
      const mode = (a?.mode ?? "shadow").toUpperCase().replace("_", " ");
      let extra = "";
      if (a && a.sampleSize > 0 && a.liveAccuracy !== undefined) {
        extra = `  live agreement ${Math.round(a.liveAccuracy * 100)}% over ${a.sampleSize} check${a.sampleSize === 1 ? "" : "s"} (early, not validated)`;
      }
      lines.push(`    ${(TYPE_LABEL[type] ?? type).padEnd(29)} ${mode.padEnd(8)} ${String(n).padStart(4)} decisions${extra}`);
      if (!a || a.mode === "shadow") {
        lines.push(`      ${NEVER_AUTO.has(type) ? "never promoted: always asks you" : `toward promotion: ${progressLine(promotionStatus(records, type))}`}`);
      }
    }

    for (const type of DECISION_TYPES) {
      if (autonomy.get(type)?.mode !== "auto") continue;
      const s = promotionStatus(records, type);
      if (s.ece !== null && s.labelled >= PROMOTION.minLabelled && s.ece >= MAX_ECE) {
        lines.push(`    Warning: ${TYPE_LABEL[type]} is on, but how sure it says it is has drifted from how often it is right (calibration error ${s.ece.toFixed(3)}, needs under ${MAX_ECE}).`);
        lines.push(`             It stays on. To go back to asking you: personify auto off ${autoName(type)}`);
      }
    }

    const ready = allStatuses(records).filter((s) => s.ready && autonomy.get(s.type)?.mode !== "auto" && trustLevel(store, s.type) !== "always_me");
    if (ready.length) {
      lines.push("", "  Ready to answer for you (nothing changes until you turn it on)");
      for (const s of ready) lines.push(`    ${readyLine(s)}`);
    }

    lines.push("", "  Deciding as you (Claude Code only; nothing happens until you turn one on)", ...behaviourStateLines(store));

    lines.push("", "  Red lines");
    lines.push("    " + withCredentialLine(settings?.redLines ?? []).map(describeRedLine).join(", "));
    lines.push("", `  Data: ${tildify(env.personifyDir, env.home)} (local only). Audit log: ${tildify(env.auditPath, env.home)}`);
  } finally {
    store.close();
  }
  return lines;
}
