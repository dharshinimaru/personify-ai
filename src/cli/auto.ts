/**
 * `personify auto`: which kinds of permission prompts personify could answer for you, and the switch.
 *
 *   personify auto                  readiness per type (from <.personify>/permission-log.jsonl)
 *   personify auto on <type>        answer that type for you; only once it is READY
 *   personify auto off [<type>]     back to asking you (everything, with no type)
 *
 * <type> is a permission type, or one of the behaviours (done_ness, question:<category>,
 * objection:<category>), which also take `--repo <name>` to switch one repo only.
 *
 * Nothing turns on by itself: the daemon only tells you when a type is ready (see daemon/autoAnswer.ts).
 */
import { existsSync } from "node:fs";
import { openStore, type Store } from "../daemon/store.js";
import { behaviourStateLines, missingWords } from "./behaviourLines.js";
import { BEHAVIOUR_KEYS, keyLabel, parseBehaviourKey } from "../engine/behaviour/keys.js";
import { behaviourRepos, behaviourStatus, turnOffBehaviour } from "../engine/behaviour/ledger.js";
import { allStatuses, autoName, clearOffer, inRepo, modeOf, NEVER_AUTO, promotionStatus, PROMOTION, readRecords, setMode, TYPE_LABEL } from "../daemon/autoAnswer.js";
import { gatesFor, trustLevel } from "../daemon/trust.js";
import type { DecisionType } from "../shared/schema.js";
import { DECISION_TYPES } from "./init.js";
import type { CliEnv } from "./env.js";

const label = (t: string): string => TYPE_LABEL[t] ?? t.replace(/_/g, " ");
/** The permission type a name refers to ("done_ness" is the done check, so its prompts are "done_prompts"). */
const typeNamed = (t: string | undefined): DecisionType | undefined => DECISION_TYPES.find((d) => autoName(d) === t);

export function autoStatusLines(env: CliEnv): string[] {
  const records = readRecords(env.personifyDir);
  const lines = ["personify auto", ""];
  if (!existsSync(env.dbPath)) return [...lines, "  Nothing here yet. Run `personify init`."];
  const store = openStore(env.dbPath);
  try {
    const byType = new Map(allStatuses(records).map((s) => [s.type, s]));
    lines.push("  Permission prompts personify could answer for you. It only answers a type you turn on.", "");
    for (const type of DECISION_TYPES) {
      const level = trustLevel(store, type);
      const s = level === "auto" ? promotionStatus(records, type, gatesFor(level)) : (byType.get(type) ?? promotionStatus(records, type));
      const mode = modeOf(store, type);
      const head = `  ${label(type).padEnd(29)} ${mode === "auto" ? "ON " : "off"}`;
      if (NEVER_AUTO.has(type)) {
        lines.push(`${head}  always asks you`);
        continue;
      }
      const acc = s.precision === null ? "" : `, right ${s.rightWhenActing} of ${s.wouldAct} times it would have answered`;
      const state = mode === "auto" ? "" : s.ready ? "  READY: `personify auto on " + autoName(type) + "`" : `  not ready: ${s.missing.join(", ")}`;
      lines.push(`${head}  ${s.labelled} answered prompts${acc}${level === "always_me" && mode !== "auto" ? "  you set it to always ask you" : state}`);
      for (const repo of [...new Set(records.flatMap((r) => (r.repo ? [r.repo] : [])))].sort()) {
        const there = store.listBehaviourModes().find((m) => m.name === `permission:${type}` && m.repo === repo)?.mode;
        if (there === "auto") lines.push(`      ON in ${repo}`);
        else if (mode !== "auto" && trustLevel(store, type, repo) !== "always_me" && promotionStatus(inRepo(records, repo), type, gatesFor(trustLevel(store, type, repo))).ready) {
          lines.push(`      READY in ${repo}: \`personify auto on ${autoName(type)} --repo ${repo}\``);
        }
      }
    }
    lines.push(
      "",
      `  Ready means: at least ${PROMOTION.minLabelled} of your answers seen, at least ${PROMOTION.minWouldAct} where it would have answered,`,
      `  right at least ${PROMOTION.minPrecision * 100}% of those, and none of the last ${PROMOTION.cleanTail} wrong.`,
      `  Types: ${DECISION_TYPES.map(autoName).join(", ")}. Turn one on with \`personify auto on <type>\`.`,
      "",
      "  Deciding as you (Claude Code only). The same gates, plus calibration error under 0.05.",
      ...behaviourStateLines(store),
      "",
      `  Names: ${BEHAVIOUR_KEYS.join(", ")}. Add --repo <name> to switch one repo.`,
      "  Never decided for you: credential access, your red lines, destructive actions, anything that spends money,",
      "  sends messages or touches external services, and questions that add work.",
      "  If you stop or correct something it did, that type goes back to asking you.",
    );
  } finally {
    store.close();
  }
  return lines;
}

export function autoCommand(args: string[], env: CliEnv): { lines: string[]; code: number } {
  const at = args.indexOf("--repo");
  const repo = at >= 0 ? args[at + 1] : undefined;
  const [sub, named] = at >= 0 ? args.filter((_, i) => i !== at && i !== at + 1) : args;
  // Turning off is the safe direction, so a bare `auto off` turns everything off.
  const target = sub === "off" && !named && at < 0 ? "--all" : named;
  if (!sub || sub === "status") return { lines: autoStatusLines(env), code: 0 };
  const usage = { lines: [`usage: personify auto [on <type> [--repo <name>]|off [<type>]]`, `  types: ${[...DECISION_TYPES.map(autoName), ...BEHAVIOUR_KEYS].join(", ")}`], code: 1 };
  const behaviour = target && parseBehaviourKey(target) ? target : undefined;
  if ((sub !== "on" && sub !== "off") || (at >= 0 && (!repo || target === "--all"))) return usage;
  if (!existsSync(env.dbPath)) return { lines: ["Nothing here yet. Run `personify init`."], code: 1 };

  const store = openStore(env.dbPath);
  try {
    if (behaviour) return behaviourSwitch(store, sub, behaviour, repo);
    const type = typeNamed(target);
    if (sub === "off") {
      const types = target === "--all" ? DECISION_TYPES : type ? [type] : null;
      if (!types) return usage;
      if (repo) {
        store.setBehaviourMode(`permission:${type}`, repo, "shadow");
        return { lines: [`Off: ${label(type!)} in ${repo}. personify will ask you again.`], code: 0 };
      }
      const perRepo = store.listBehaviourModes().filter((m) => m.mode === "auto" && types.some((t) => m.name === `permission:${t}`));
      for (const m of perRepo) store.setBehaviourMode(m.name, m.repo, "shadow");
      const changed = types.filter((t) => modeOf(store, t) === "auto");
      for (const t of changed) {
        setMode(store, t, "shadow");
        clearOffer(env.personifyDir, t);
      }
      const also = target === "--all" ? BEHAVIOUR_KEYS.filter((k) => turnOffBehaviour(store, k) > 0).map(keyLabel) : [];
      const off = [...changed.map(label), ...perRepo.map((m) => `${label(m.name.slice("permission:".length))} in ${m.repo}`), ...also];
      return { lines: [off.length ? `Off: ${off.join(", ")}. personify will ask you again.` : "Nothing was on."], code: 0 };
    }

    if (!type) return usage;
    if (NEVER_AUTO.has(type)) return { lines: [`${label(type)} always ask you. This can't be turned on.`], code: 1 };
    const on = (): boolean => (repo ? store.listBehaviourModes().some((m) => m.name === `permission:${type}` && m.repo === repo && m.mode === "auto") : modeOf(store, type) === "auto");
    const where = repo ? ` in ${repo}` : "";
    if (on()) return { lines: [`${label(type)}${where} are already on.`], code: 0 };
    const level = trustLevel(store, type, repo);
    if (level === "always_me") return { lines: [`You set ${label(type)}${where} to always ask you. Change it with \`personify trust\` first.`], code: 1 };
    const s = promotionStatus(inRepo(readRecords(env.personifyDir), repo), type, gatesFor(level));
    if (!s.ready) return { lines: [`Not ready to answer ${label(type)}${where} yet: ${s.missing.join(", ")}.`, "Run `personify auto` to see progress."], code: 1 };
    if (repo) store.setBehaviourMode(`permission:${type}`, repo, "auto");
    else setMode(store, type, "auto", s.labelled);
    const lines = [
      `On: personify will answer ${label(type)}${where} for you when it is confident (right ${s.rightWhenActing} of ${s.wouldAct} times so far).`,
      "Your red lines, credential access and destructive actions still ask you. Stop or correct an answer and it turns itself off.",
      `Turn off any time: personify auto off ${target}${repo ? ` --repo ${repo}` : ""}`,
    ];
    return { lines, code: 0 };
  } finally {
    store.close();
  }
}

function behaviourSwitch(store: Store, sub: "on" | "off", name: string, repo?: string): { lines: string[]; code: number } {
  const what = `${keyLabel(name)}${repo ? ` in ${repo}` : ""}`;
  if (sub === "off") {
    if (repo) {
      store.setBehaviourMode(name, repo, "shadow");
      return { lines: [`Off: ${what}. personify will only watch.`], code: 0 };
    }
    // "done_ness" also names the finishing-command prompts of older versions: off means both.
    const prompts = name === "done_ness" && modeOf(store, "done_ness") === "auto";
    if (prompts) setMode(store, "done_ness", "shadow");
    return { lines: [turnOffBehaviour(store, name) > 0 || prompts ? `Off: ${what}. personify will only watch.` : "Nothing was on."], code: 0 };
  }
  if (repo && !behaviourRepos(store, name).includes(repo)) return { lines: [`Nothing seen for ${keyLabel(name)} in a repo called ${repo}.`], code: 1 };
  const s = behaviourStatus(store, name, repo);
  if (!s.ready) return { lines: [`Not ready for ${what} yet: ${missingWords(s)}.`, "Run `personify auto` to see progress."], code: 1 };
  store.setBehaviourMode(name, repo ?? "", "auto");
  return {
    lines: [
      `On: ${what} (right ${s.rightWhenActing} of ${s.wouldAct} times it was sure; calibration error ${s.ece?.toFixed(3) ?? "n/a"}).`,
      "Your red lines, credential access and destructive actions still ask you. Reverse one of its calls and it turns itself off.",
      `Turn off any time: personify auto off ${name}${repo ? ` --repo ${repo}` : ""}`,
    ],
    code: 0,
  };
}
