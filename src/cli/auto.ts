/**
 * `personify auto`: which kinds of permission prompts personify could answer for you, and the switch.
 *
 *   personify auto                  readiness per type (from <.personify>/permission-log.jsonl)
 *   personify auto on <type>        answer that type for you; only once it is READY
 *   personify auto off <type>|--all back to asking you
 *
 * Nothing turns on by itself: the daemon only tells you when a type is ready (see daemon/autoAnswer.ts).
 */
import { existsSync } from "node:fs";
import { openStore } from "../daemon/store.js";
import { allStatuses, clearOffer, modeOf, NEVER_AUTO, promotionStatus, PROMOTION, readRecords, setMode, TYPE_LABEL } from "../daemon/autoAnswer.js";
import type { DecisionType } from "../shared/schema.js";
import { DECISION_TYPES } from "./init.js";
import type { CliEnv } from "./env.js";

const label = (t: string): string => TYPE_LABEL[t] ?? t.replace(/_/g, " ");
const isType = (t: string | undefined): t is DecisionType => !!t && (DECISION_TYPES as string[]).includes(t);

export function autoStatusLines(env: CliEnv): string[] {
  const records = readRecords(env.personifyDir);
  const lines = ["personify auto", ""];
  if (!existsSync(env.dbPath)) return [...lines, "  Nothing here yet. Run `personify init`."];
  const store = openStore(env.dbPath);
  try {
    const byType = new Map(allStatuses(records).map((s) => [s.type, s]));
    lines.push("  Permission prompts personify could answer for you. It only answers a type you turn on.", "");
    for (const type of DECISION_TYPES) {
      const s = byType.get(type) ?? promotionStatus(records, type);
      const mode = modeOf(store, type);
      const head = `  ${label(type).padEnd(29)} ${mode === "auto" ? "ON " : "off"}`;
      if (NEVER_AUTO.has(type)) {
        lines.push(`${head}  always asks you`);
        continue;
      }
      const acc = s.precision === null ? "" : `, right ${s.rightWhenActing} of ${s.wouldAct} times it would have answered`;
      const state = mode === "auto" ? "" : s.ready ? "  READY: `personify auto on " + type + "`" : `  not ready: ${s.missing.join(", ")}`;
      lines.push(`${head}  ${s.labelled} answered prompts${acc}${state}`);
    }
    lines.push(
      "",
      `  Ready means: at least ${PROMOTION.minLabelled} of your answers seen, at least ${PROMOTION.minWouldAct} where it would have answered,`,
      `  right at least ${PROMOTION.minPrecision * 100}% of those, and none of the last ${PROMOTION.cleanTail} wrong.`,
      `  Types: ${DECISION_TYPES.join(", ")}. Turn one on with \`personify auto on <type>\`.`,
      "  Never answered for you: credential access, your red lines, destructive actions, questions to you.",
      "  If you stop or correct an answer it gave, that type goes back to asking you.",
    );
  } finally {
    store.close();
  }
  return lines;
}

export function autoCommand(args: string[], env: CliEnv): { lines: string[]; code: number } {
  const [sub, target] = args;
  if (!sub || sub === "status") return { lines: autoStatusLines(env), code: 0 };
  const usage = { lines: [`usage: personify auto [on <type>|off <type>|off --all]`, `  types: ${DECISION_TYPES.join(", ")}`], code: 1 };
  if (sub !== "on" && sub !== "off") return usage;
  if (!existsSync(env.dbPath)) return { lines: ["Nothing here yet. Run `personify init`."], code: 1 };

  const store = openStore(env.dbPath);
  try {
    if (sub === "off") {
      const types = target === "--all" ? DECISION_TYPES : isType(target) ? [target] : null;
      if (!types) return usage;
      const changed = types.filter((t) => modeOf(store, t) === "auto");
      for (const t of changed) {
        setMode(store, t, "shadow");
        clearOffer(env.personifyDir, t);
      }
      return { lines: [changed.length ? `Off: ${changed.map(label).join(", ")}. personify will ask you again.` : "Nothing was on."], code: 0 };
    }

    if (!isType(target)) return usage;
    if (NEVER_AUTO.has(target)) return { lines: [`${label(target)} always ask you. This can't be turned on.`], code: 1 };
    if (modeOf(store, target) === "auto") return { lines: [`${label(target)} are already on.`], code: 0 };
    const s = promotionStatus(readRecords(env.personifyDir), target);
    if (!s.ready) return { lines: [`Not ready to answer ${label(target)} yet: ${s.missing.join(", ")}.`, "Run `personify auto` to see progress."], code: 1 };
    setMode(store, target, "auto", s.labelled);
    const lines = [
      `On: personify will answer ${label(target)} for you when it is confident (right ${s.rightWhenActing} of ${s.wouldAct} times so far).`,
      "Your red lines, credential access and destructive actions still ask you. Stop or correct an answer and it turns itself off.",
      `Turn off any time: personify auto off ${target}`,
    ];
    return { lines, code: 0 };
  } finally {
    store.close();
  }
}
