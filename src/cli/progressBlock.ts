/** The first lines of `personify status`: for each thing that can be turned on, where it stands. */
import { answeredThisWeek } from "../daemon/firstAnswer.js";
import { leadType } from "./progress.js";
import { autoName, NEVER_AUTO, promotionStatus, readRecords, TYPE_LABEL, type Gates, type TypeStatus } from "../daemon/autoAnswer.js";
import type { Store } from "../daemon/store.js";
import { gatesFor, trustLevel } from "../daemon/trust.js";
import { BEHAVIOUR_KEYS, parseBehaviourKey } from "../engine/behaviour/keys.js";
import { behaviourMode, behaviourStatus } from "../engine/behaviour/ledger.js";
import type { BehaviourKind, DecisionType } from "../shared/schema.js";

const WEEK_MS = 7 * 24 * 3_600_000;
const NAME = 21;
const indent = " ".repeat(NAME + 2);

export function bar(have: number, need: number): string {
  const full = need > 0 ? Math.max(0, Math.min(10, Math.floor((have / need) * 10))) : 10;
  return "█".repeat(full) + "░".repeat(10 - full);
}

const row = (title: string, rest: string): string => `  ${title.padEnd(NAME)}${rest}`;

interface Candidate {
  /** What `personify auto on` takes. */
  name: string;
  status: TypeStatus;
  gates: Gates;
}

function watching(title: string, c: Candidate, noun: "prompts" | "cases", after: string): string[] {
  const { status: s, gates } = c;
  const right = s.precision === null ? "" : ` · ${Math.round(s.precision * 100)}% right so far`;
  let progress: string;
  if (s.labelled < gates.minLabelled) {
    progress = `${bar(s.labelled, gates.minLabelled)}  ${s.labelled} of ${gates.minLabelled} ${noun === "prompts" ? "answered prompts" : "past cases"}${right}`;
    if (s.liveShadow > 0) progress += ` · ${Math.min(s.liveShadow, gates.minLive)} of ${gates.minLive} live`;
  } else if (s.liveShadow < gates.minLive) {
    progress = `${bar(s.liveShadow, gates.minLive)}  ${s.liveShadow} of ${gates.minLive} live ${noun}${right}`;
  } else {
    progress = `${bar(9, 10)}  enough ${noun}, not sure enough yet${right}`;
  }
  return [row(title, `WATCHING   ${progress}`), `${indent}${after}`];
}

/** The one closest to ready: fewest things missing, then most seen. */
const closest = (cs: Candidate[]): Candidate =>
  [...cs].sort((a, b) => b.status.labelled - a.status.labelled || a.status.missing.length - b.status.missing.length)[0]!;

function permissionBlock(dir: string, store: Store, types: DecisionType[], now: number): string[] {
  const title = "Permission prompts";
  const records = readRecords(dir);
  const allowed = types.filter((t) => !NEVER_AUTO.has(t));
  const modes = store.listBehaviourModes();
  const auto = new Set(store.listAutonomy().filter((a) => a.mode === "auto").map((a) => a.decisionType));
  const inRepos = modes.filter((m) => m.mode === "auto" && m.name.startsWith("permission:"));
  const candidates = allowed
    .filter((t) => trustLevel(store, t) !== "always_me")
    .map((t): Candidate => {
      const gates = gatesFor(trustLevel(store, t));
      return { name: autoName(t), status: promotionStatus(records, t, gates), gates };
    });
  const ready = candidates.filter((c) => c.status.ready && !auto.has(c.status.type));
  const readyLines = ready.map((c) => `${indent}READY · run: personify auto on ${c.name}`);
  if (auto.size > 0 || inRepos.length > 0) {
    const week = records.filter((r) => r.auto && now - Date.parse(r.ts) < WEEK_MS);
    const where = auto.size > 0 ? "" : ` (in ${[...new Set(inRepos.map((m) => m.repo))].join(", ")})`;
    return [
      row(title, `ON · answered ${Math.max(week.length, answeredThisWeek(store, now).length)} for you this week · ${week.filter((r) => r.outcome !== "accepted").length} undone${where}`),
      `${indent}Turn off any time: personify auto off`,
      ...readyLines,
    ];
  }
  if (ready.length > 0) {
    const first = ready.find((c) => c.status.type === "ask_or_proceed") ?? ready[0]!;
    return [row(title, `READY · run: personify auto on ${first.name}`), ...ready.filter((c) => c !== first).map((c) => `${indent}Also ready: personify auto on ${c.name}`)];
  }
  const lead = leadType(records, store, types);
  if (!lead) return [row(title, "OFF · you set these to always ask you")];
  const [first, second] = watching(title, { name: autoName(lead.type), status: lead.status, gates: lead.gates }, "prompts", "You'll get a notification when it's ready.");
  return [first!, `${second} (${TYPE_LABEL[lead.type] ?? lead.type})`];
}

function behaviourBlock(store: Store, title: string, kind: BehaviourKind, did: string, now: number): string[] {
  const names = BEHAVIOUR_KEYS.filter((n) => parseBehaviourKey(n)!.behaviour === kind);
  const on = store.listBehaviourModes().filter((m) => names.includes(m.name) && m.mode === "auto" && behaviourMode(store, m.name, m.repo || undefined) === "auto");
  if (on.length > 0) {
    const week = store.listBehaviour({ behaviour: kind }).filter((r) => r.auto && now - Date.parse(r.ts) < WEEK_MS);
    return [row(title, `ON · ${did} ${week.length} time${week.length === 1 ? "" : "s"} this week · ${week.filter((r) => r.outcome === "rejected" || r.outcome === "undone").length} undone`)];
  }
  const candidates = names
    .filter((n) => trustLevel(store, parseBehaviourKey(n)!.category) !== "always_me")
    .map((n): Candidate => ({ name: n, status: behaviourStatus(store, n), gates: gatesFor(trustLevel(store, parseBehaviourKey(n)!.category)) }));
  if (candidates.length === 0) return [row(title, "OFF · you set this to always ask you")];
  const ready = candidates.filter((c) => c.status.ready);
  if (ready.length > 0) return ready.map((c, i) => row(i === 0 ? title : "", `READY · run: personify auto on ${c.name}`));
  return watching(title, closest(candidates), "cases", "Not ready yet. This line will say when it is.");
}

export function progressBlock(dir: string, store: Store, types: DecisionType[], now: number = Date.now()): string[] {
  return [
    ...permissionBlock(dir, store, types, now),
    ...behaviourBlock(store, "Done check", "done", "sent work back", now),
    ...behaviourBlock(store, "Questions", "question", "answered", now),
    ...behaviourBlock(store, "Catching work", "objection", "stopped a change", now),
  ];
}
