/**
 * `personify on <kind>` and `personify off <kind>`. A kind name switches everything underneath that has
 * earned it. The older names (`auto on ask_or_proceed`, `question:scope`, `--repo`, `--agent`) still work
 * and switch only what they always did.
 */
import { existsSync } from "node:fs";
import { autoCommand } from "../cli/auto.js";
import type { CliEnv } from "../cli/env.js";
import { openStore } from "../daemon/store.js";
import { WORK_KEY } from "../engine/behaviour/work.js";
import { setSuggest, setUserOff } from "../v3/autonomy.js";
import { kindRows, type Row } from "./kinds.js";
import { uiOfMode } from "./autoOn.js";
import { clearPaused } from "./paused.js";
import { parseUiKind, UI, UI_KINDS, type UiKind } from "./words.js";

type Out = { lines: string[]; code: number };

const NOT_SET_UP: Out = { lines: ["Nothing here yet. Run: personify init"], code: 1 };

export const kindNames = (): string => UI_KINDS.map((k) => UI[k].names[0]!).join(", ");

const usage = (sub: "on" | "off"): Out => ({ lines: [`Say which one: personify ${sub} <name>   or: personify ${sub} all`, `Kinds: ${kindNames()}`], code: 1 });

const notReady = (r: Row): string =>
  r.locked
    ? `${r.label} is always your call, so it can't be turned on.`
    : `${r.label} isn't ready yet: ${r.detail}. It keeps learning: nothing changes for your agent. See: personify status`;

/** What it will do now, one line. */
const WILL: Partial<Record<UiKind, string>> = {
  prompts: "It answers the permission prompts it is sure you would approve.",
  done: "It sends unfinished work back with a fix list, at most twice.",
};

function turnedOn(r: Row): string[] {
  return [
    `On: ${r.label} (${r.detail}). ${WILL[r.ui] ?? "It steers your agent, or asks you, when it is sure."}`,
    `Your red lines still wait for you. Turn off: personify off ${UI[r.ui].names[0]}`,
  ];
}

/** `auto on|off <old name> [--repo r] [--agent a]`, said in plain words. */
function older(env: CliEnv, sub: "on" | "off", args: string[], name: string): Out {
  const r = autoCommand([sub, ...args], env);
  // The old permission names (`auto on scope`) are about permission prompts.
  const ui = ["ask_or_proceed", "file_placement", "library_choice", "scope", "done_prompts", "destructive"].includes(name) ? "prompts" : uiOfMode(name);
  if (!ui) return unknown(name);
  const label = UI[ui].label;
  const flag = (f: string): string | undefined => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);
  const repo = flag("--repo");
  const agent = flag("--agent");
  const where = `${repo ? ` in ${repo}` : ""}${agent && agent !== "claude_code" ? ` (${agent === "cursor" ? "Cursor" : "Codex"})` : ""}`;
  if (r.code === 0) {
    const store = openStore(env.dbPath);
    try {
      clearPaused(store, ui);
      // Your `off` is remembered, so it isn't turned back on by itself.
      setUserOff(store, ui, sub === "off");
    } finally {
      store.close();
    }
    return { lines: [sub === "on" ? `On: ${label}${where}. Turn off: personify off ${UI[ui].names[0]}` : `Off: ${label}${where}. It's back to asking you.`], code: 0 };
  }
  return { lines: [ui === "risk" || name === "destructive" ? "Risky actions are always your call, so this can't be turned on." : `${label}${where} isn't ready yet. See where it stands: personify status`], code: r.code };
}

const unknown = (name: string): Out => ({ lines: [`There's no kind called "${name}". Kinds: ${kindNames()}, all`], code: 1 });

export function switchCommand(sub: "on" | "off", args: string[], env: CliEnv, viaAuto = false): Out {
  // Anything with flags, or a name only `auto` knew, keeps its old meaning.
  const flags = args.some((a) => a.startsWith("--") && a !== "--all");
  const joined = args.filter((a) => !a.startsWith("--")).join(" ").trim();
  const all = args.includes("--all") || joined.toLowerCase() === "all" || (sub === "off" && viaAuto && !args.length);
  if (!existsSync(env.dbPath)) return NOT_SET_UP;
  if (!all && !joined) return usage(sub);
  const ui = all ? undefined : parseUiKind(joined);
  // `auto on scope` always meant the scope prompts; `on scope` means the Scope kind.
  const oldPermission = viaAuto && ["scope", "file_placement"].includes(joined);
  if (!all && (flags || !ui || oldPermission)) {
    const name = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--")) ?? joined;
    return older(env, sub, args, name);
  }

  const store = openStore(env.dbPath);
  try {
    const rows = kindRows(store, env.personifyDir).filter((r) => all || r.ui === ui);
    if (sub === "off") {
      const was = rows.filter((r) => r.state === "On" || r.state === "Paused");
      // Switch off whatever is switched, proven or not.
      for (const r of rows) {
        for (const p of r.parts) {
          p.set("shadow");
          setSuggest(store, p.key, false);
        }
        clearPaused(store, r.ui);
        setUserOff(store, r.ui, true);
      }
      return { lines: [was.length ? `Off: ${was.map((r) => r.label).join(", ")}. It's back to asking you.` : all ? "Nothing was on." : `${rows[0]!.label} wasn't on.`], code: 0 };
    }
    const lines: string[] = [];
    let changed = 0;
    for (const r of rows) {
      // With `all`, only what is actually ready counts as asking for it.
      if (!all || r.parts.some((p) => p.ready)) setUserOff(store, r.ui, false);
      const ready = r.parts.filter((p) => p.ready && !p.on);
      if (ready.length) {
        for (const p of ready) p.set("auto");
        clearPaused(store, r.ui);
        changed++;
      } else if (!all) {
        if (r.suggests) return { lines: [`${r.label} is on (suggests only). It turns fully on once it's proven.`], code: 0 };
        if (r.state === "On") return { lines: [`${r.label} is already on.`], code: 0 };
        return { lines: [notReady(r)], code: 1 };
      }
    }
    if (!changed) return { lines: ["Nothing is ready to turn on yet. See where each kind stands: personify status"], code: 1 };
    const now = kindRows(store, env.personifyDir);
    for (const r of rows) {
      const after = now.find((x) => x.ui === r.ui)!;
      if (after.state === "On" && !after.suggests && (r.state !== "On" || r.suggests)) lines.push(...turnedOn(after));
    }
    return { lines, code: 0 };
  } finally {
    store.close();
  }
}
