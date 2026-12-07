/**
 * The dial, per category: auto (may earn auto with fewer samples), ask (the normal bar), me (never).
 * `personify trust` shows it; `personify trust <category> auto|ask|me [--repo <name>]` sets it.
 * It switches nothing on: `personify auto on` still does that.
 */
import { existsSync } from "node:fs";
import { openStore, type Store } from "../daemon/store.js";
import { turnOffBehaviour } from "../engine/behaviour/ledger.js";
import { BEHAVIOUR_KEYS, parseBehaviourKey } from "../engine/behaviour/keys.js";
import { modeOf, setMode, TYPE_LABEL } from "../daemon/autoAnswer.js";
import type { DecisionType, TrustLevel, TrustSetting } from "../shared/schema.js";
import { TRUST_CATEGORIES } from "./agentSettings.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";

const WORD: Record<TrustLevel, string> = { auto: "auto", ask: "ask", always_me: "always me" };
const FROM: Record<TrustSetting["source"], string> = { user: "you", agent_settings: "your agent settings", permission_mode: "sessions you ran without prompts" };
const LABEL: Record<string, string> = { ...TYPE_LABEL, done_ness: "done checks and finishing" };

export function parseLevel(s: string): TrustLevel | undefined {
  const v = s.trim().toLowerCase().replace(/[ _-]+/g, "");
  if (v === "auto") return "auto";
  if (v === "ask") return "ask";
  return v === "me" || v === "always" || v === "alwaysme" ? "always_me" : undefined;
}

/** Set one dial. "always me" also switches off anything already on for that category. */
export function setTrustLevel(store: Store, t: TrustSetting): void {
  store.setTrust(t);
  if (t.level !== "always_me") return;
  for (const name of BEHAVIOUR_KEYS) {
    if (parseBehaviourKey(name)!.category !== t.category) continue;
    if (!t.repo) turnOffBehaviour(store, name);
    else store.setBehaviourMode(name, t.repo, "shadow");
  }
  if (!t.repo && modeOf(store, t.category) === "auto") setMode(store, t.category, "shadow");
  const prompts = `permission:${t.category}`;
  for (const m of store.listBehaviourModes().filter((x) => x.name === prompts && (!t.repo || x.repo === t.repo))) store.setBehaviourMode(prompts, m.repo, "shadow");
}

/**
 * What init does with the proposals: keep your own earlier choices, apply the rest, and say which
 * kinds start with a different bar. No question; `personify trust` changes any of it.
 */
export async function applyTrust(store: Store, proposed: TrustSetting[]): Promise<string[]> {
  await trustStep({ print: () => {}, ask: async () => "", confirm: async () => false, eof: () => true, close: () => {} }, store, proposed);
  const rows = store.listTrust().filter((t) => t.level !== "ask");
  if (rows.length === 0) return [];
  const words: Record<TrustLevel, string> = { auto: "can be ready sooner", ask: "", always_me: "always left to you" };
  return [
    "  From your agent settings:",
    ...rows.map((r) => `    · ${LABEL[r.category] ?? r.category}${r.repo ? ` in ${r.repo}` : ""}: ${words[r.level]}`),
    "  Change any of these with `personify trust`.",
  ];
}

/**
 * The init step: one dial per category, pre-filled from what was found. Your own earlier choices
 * are kept. Saves every row, including per-repo ones.
 */
export async function trustStep(io: Prompter, store: Store, proposed: TrustSetting[]): Promise<void> {
  const mine = new Map(store.listTrust().filter((t) => t.source === "user").map((t) => [`${t.category}\n${t.repo}`, t]));
  const rows = proposed.map((p) => mine.get(`${p.category}\n${p.repo}`) ?? p);
  const global = TRUST_CATEGORIES.map((c) => rows.find((r) => r.category === c && r.repo === "") ?? ({ category: c, repo: "", level: "ask", source: "agent_settings" } as TrustSetting));

  io.print("  What may personify decide for you, once it has earned it? (Nothing is switched on here.)");
  io.print("    auto = may earn it with fewer samples, ask = the normal bar, me = always you");
  global.forEach((r, i) => io.print(`    ${i + 1}. ${(LABEL[r.category] ?? r.category).padEnd(30)} ${WORD[r.level]}${r.level === "ask" && r.source !== "user" ? "" : `  (from ${FROM[r.source]})`}`));
  io.print("    -  destructive actions            always me, locked");
  for (const r of rows.filter((x) => x.repo)) io.print(`       in ${r.repo}: ${LABEL[r.category] ?? r.category} is ${WORD[r.level]} (from ${FROM[r.source]})`);

  const changed = new Map<number, TrustLevel>();
  for (;;) {
    const ans = await io.ask("Changes (e.g. 2=me 4=auto), or Enter to keep:");
    const parts = ans.split(/[\s,]+/).filter(Boolean).map((p) => /^(\d+)=(.+)$/.exec(p));
    const parsed = parts.map((m) => (m ? { i: Number(m[1]) - 1, level: parseLevel(m[2]!) } : null));
    if (parsed.every((p) => p && p.level && p.i >= 0 && p.i < global.length)) {
      for (const p of parsed) changed.set(p!.i, p!.level!);
      break;
    }
    io.print("  Didn't understand that. Use number=auto, number=ask or number=me.");
  }
  global.forEach((r, i) => {
    const level = changed.get(i);
    setTrustLevel(store, level ? { ...r, level, source: "user" } : r);
  });
  const stale = store.listTrust().filter((t) => t.repo && t.source !== "user" && !rows.some((r) => r.category === t.category && r.repo === t.repo));
  for (const t of stale) store.setTrust({ ...t, level: "ask" });
  for (const r of rows.filter((x) => x.repo)) setTrustLevel(store, r);
}

export function trustCommand(args: string[], env: CliEnv): { lines: string[]; code: number } {
  const usage = { lines: [`usage: personify trust [<category> auto|ask|me [--repo <name>]]`, `  categories: ${TRUST_CATEGORIES.join(", ")}`], code: 1 };
  const at = args.indexOf("--repo");
  const repo = at >= 0 ? args[at + 1] : "";
  const [category, word, extra] = at >= 0 ? args.filter((_, i) => i !== at && i !== at + 1) : args;
  if (repo === undefined || extra !== undefined) return usage;
  if (!existsSync(env.dbPath)) return { lines: ["Nothing here yet. Run `personify init`."], code: 1 };
  const store = openStore(env.dbPath);
  try {
    if (category !== undefined) {
      const level = word === undefined ? undefined : parseLevel(word);
      if (!TRUST_CATEGORIES.includes(category as DecisionType) || !level) return usage;
      setTrustLevel(store, { category: category as DecisionType, repo, level, source: "user" });
      return { lines: [`${LABEL[category] ?? category}${repo ? ` in ${repo}` : ""}: ${WORD[level]}.`], code: 0 };
    }
    const rows = store.listTrust();
    const lines = ["personify trust", ""];
    for (const c of TRUST_CATEGORIES) {
      const mine = rows.filter((r) => r.category === c);
      const everywhere = mine.find((r) => r.repo === "");
      lines.push(`  ${c.padEnd(16)} ${WORD[everywhere?.level ?? "ask"].padEnd(10)}${everywhere && everywhere.level !== "ask" ? `from ${FROM[everywhere.source]}` : ""}`);
      for (const r of mine.filter((x) => x.repo && x.level !== (everywhere?.level ?? "ask"))) lines.push(`    in ${r.repo}: ${WORD[r.level]} (from ${FROM[r.source]})`);
    }
    lines.push("  destructive      always me  locked", "", "  Change one: personify trust <category> auto|ask|me [--repo <name>]");
    return { lines, code: 0 };
  } finally {
    store.close();
  }
}
