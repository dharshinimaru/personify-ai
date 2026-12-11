/**
 * `personify review`: quick cards. y = it was right, n = it was wrong (and what you'd have wanted),
 * s or Enter = skip, q = quit. Each answer is saved at once and says what it changed.
 *
 * `personify review --teach <kind>`: the same, over past decisions of one kind that were never checked.
 */
import type { Prompter } from "../cli/io.js";
import type { Store } from "../daemon/store.js";
import { personifyHome } from "../daemon/store.js";
import { callsOf, lastSession, needsLook, ordered } from "../v3/log.js";
import type { V3Record } from "../v3/record.js";
import { applyDepends, applyReview, byTheirRule, candidateRule } from "../v3/review.js";
import { DEPENDS_QUESTION } from "../persona/conditions.js";
import { offerReasonRule, saveWhy, WHY_PROMPT, whyAsker } from "../persona/reason.js";
import { DAY3, userOff } from "../v3/autonomy.js";
import { saveTaught, teachCards } from "../v3/teach.js";
import { autoTurnOn, stuckLine } from "./autoOn.js";
import { actOf, toCheck } from "./actions.js";
import { kindRows } from "./kinds.js";
import { findNumbered, numbered, timeOf, whatOf, whereOf, whyOf } from "./log.js";
import { wrapText } from "./style.js";
import { plural, UI, uiOfKind, type UiKind } from "./words.js";

const INDENT = "     ";

const IT: Record<string, string> = {
  held: "It held this",
  steered: "It steered your agent",
  "asked you": "It asked you first",
  "answered for you": "It answered for you",
  "sent back": "It sent the work back",
  "let it through": "It let it through",
  "would steered": "It would have steered",
  "would asked you": "It would have asked you first",
  "would sent back": "It would have sent the work back",
};

function card(r: V3Record, now: Date): string[] {
  const d = actOf(r);
  const said = IT[`${d.would ? "would " : ""}${d.act}`] ?? IT[d.act]!;
  const did = r.choice === undefined || r.verdict ? "." : r.choice === "proceed" ? ", and you kept it." : ", and you changed or stopped it.";
  return [...wrapText(`${said}: ${whyOf(r)}`, INDENT), ...wrapText(`The agent: ${whatOf(r)}${did}`, INDENT)];
}

/** "Scope: 4 of 30" after an answer. */
function progressOf(store: Store, dir: string, r: V3Record): string {
  const row = kindRows(store, dir).find((x) => x.ui === uiOfKind(r.kind))!;
  return `${row.label}: ${row.detail}${row.state === "Learning" ? "" : ` (${row.state})`}`;
}

export interface ReviewOptions {
  /** Only this session's calls. */
  sessionId?: string;
  /** Only this one, by its number in `personify log`. */
  only?: number;
  now?: Date;
  /** Where the permission log lives. */
  dir?: string;
}

function deck(store: Store, o: ReviewOptions, now: Date): V3Record[] | string {
  if (o.only !== undefined) {
    const r = findNumbered(store, o.only);
    if (!r) return `There is no #${o.only}. See the numbers with: personify log`;
    if (byTheirRule(r)) return `#${o.only} was your own red line or instruction, not a guess. Change red lines with: personify redlines`;
    return [r];
  }
  if (o.sessionId !== undefined) {
    const id = o.sessionId === "last" ? lastSession(store, true) : o.sessionId;
    return id ? ordered(callsOf(store, id).filter((r) => needsLook(r) && !byTheirRule(r))).worth : [];
  }
  return toCheck(store, now);
}

export async function reviewSession(store: Store, io: Prompter, session?: string | ReviewOptions): Promise<number> {
  const o: ReviewOptions = typeof session === "object" ? session : session === undefined ? {} : { sessionId: session };
  const now = o.now ?? new Date();
  const found = deck(store, o, now);
  if (typeof found === "string") {
    io.print(found);
    return 0;
  }
  if (!found.length) {
    io.print("Nothing to check right now.");
    return 0;
  }
  const items = numbered(store, found);
  const asksWhy = whyAsker(store);
  io.print(`${items.length} to check (y = right · n = wrong · d = it depends · s = skip · q = quit)`);
  let done = 0;
  for (let i = 0; i < items.length && !io.eof(); i++) {
    const r = items[i]!;
    io.print("");
    io.print(`${i + 1}/${items.length}  ${whereOf(r)} · ${timeOf(r.ts, now)} · #${r.n}`);
    for (const l of card(r, now)) io.print(l);
    let a = "";
    for (;;) {
      a = (await io.ask(`${INDENT}Was it right? y/n/d/s `)).trim().toLowerCase();
      if (["y", "n", "d", "s", "q", ""].includes(a) || io.eof()) break;
      io.print(`${INDENT}Type y, n, d, s or q.`);
    }
    if (a === "q") break;
    if (a === "d") {
      if (applyDepends(store, r, await io.ask(`${INDENT}${DEPENDS_QUESTION}`), now)) {
        done++;
        io.print(`${INDENT}Saved: it depends.`);
      }
      continue;
    }
    if (a !== "y" && a !== "n") continue;
    let alt: { text: string; side?: string } | undefined;
    if (a === "n") {
      io.print(`${INDENT}What would you have wanted?  1 let it through  2 ask me  3 type your own`);
      const t = (await io.ask(`${INDENT}> `)).trim();
      if (t === "1") alt = { text: "Just go ahead", side: "proceed" };
      else if (t === "2") alt = { text: "Ask me first", side: "check" };
      else {
        const own = t === "3" ? (await io.ask(`${INDENT}In your words: `)).trim() : t;
        alt = own ? { text: own } : undefined;
      }
    }
    let next = applyReview(store, r, a === "y" ? "right" : "wrong", alt);
    done++;
    if (asksWhy(a === "n") && !io.eof()) next = saveWhy(store, next.id, await io.ask(`${INDENT}${WHY_PROMPT}`), now) ?? next;
    io.print(`${INDENT}Saved. ${progressOf(store, o.dir ?? personifyHome(), next)}`);
    const rule = candidateRule(store, next);
    if (rule) {
      store.upsertRule(rule);
      if (await io.confirm(`${INDENT}You've said this ${rule.timesSeen} times. Make it a rule: "${rule.text}"?`)) {
        store.upsertRule({ ...rule, confirmedByUser: true, active: true });
        io.print(`${INDENT}Rule added.`);
      } else io.print(`${INDENT}Kept as a suggestion (not active).`);
    } else await offerReasonRule(store, io, next, INDENT, now);
  }
  io.print("");
  io.print(`Checked ${done}.`);
  return done;
}

const TEACH_MAX = 20;
/** Cards past the number needed, to make up for skips. */
const TEACH_SPARE = 5;

/** Quick cards for one kind, from the user's own past sessions. Turns the kind on if that was enough. */
/** What a teach card about the agent's words asks: "go ahead?" means nothing for work already finished. */
const TEACH_ASK: Partial<Record<UiKind, string>> = {
  done: "Were you happy to call that done?",
  scope: "Was that about the right amount of change?",
  checkins: "Fine for it to carry on from there?",
};

export async function teachSession(store: Store, io: Prompter, ui: UiKind, o: { now?: Date; dir?: string } = {}): Promise<number> {
  const now = o.now ?? new Date();
  const dir = o.dir ?? personifyHome();
  const { label, names, kind } = UI[ui];
  if (ui === "prompts") {
    io.print("Permission prompts learn from the prompts you answer. There is nothing extra to label.");
    return 0;
  }
  const row = () => kindRows(store, dir).find((x) => x.ui === ui)!;
  const checked = (): number => row().parts.find((p) => p.key === `v3:${kind}`)?.suggest?.checked ?? 0;
  const need = Math.max(0, DAY3.minChecked - checked());
  const cards = teachCards(store, kind, Math.min(TEACH_MAX, need ? need + TEACH_SPARE : TEACH_MAX / 2));
  if (!cards.length) {
    io.print(`No past ${label} decisions of yours to show right now. Use your agent a while, then try: personify review --teach ${names[0]}`);
    return 0;
  }
  io.print(need ? `${label}: ${plural(need, "more example")} needed to start helping.` : `${label}: ${plural(cards.length, "past decision")} to label.`);
  // A command or a file change is something it was about to do; anything else is what it said it had done.
  const askFor = (context: string): string => (/^(ran|edited|wrote|deleted): /.test(context) ? undefined : TEACH_ASK[ui]) ?? "Let it go ahead without a word?";
  io.print("From your own sessions. (y = yes, fine · n = no, ask me · d = it depends · s = skip · q = quit)");
  let done = 0;
  const asksWhy = whyAsker(store);
  for (let i = 0; i < cards.length && !io.eof(); i++) {
    const r = cards[i]!.record;
    io.print("");
    io.print(`${i + 1}/${cards.length}  ${whereOf(r)} · ${timeOf(r.ts, now)}`);
    for (const l of wrapText(`The agent: ${whatOf(r)}`, INDENT)) io.print(l);
    let a = "";
    for (;;) {
      a = (await io.ask(`${INDENT}${askFor(r.context)} y/n/d/s `)).trim().toLowerCase();
      if (["y", "n", "d", "s", "q", ""].includes(a) || io.eof()) break;
      io.print(`${INDENT}Type y, n, d, s or q.`);
    }
    if (a === "q") break;
    if (a === "d") {
      if (applyDepends(store, r, await io.ask(`${INDENT}${DEPENDS_QUESTION}`), now)) io.print(`${INDENT}Saved: it depends.`);
      continue;
    }
    if (a !== "y" && a !== "n") continue;
    const taught = saveTaught(store, cards[i]!, a === "y", now);
    done++;
    if (asksWhy(a === "n") && !io.eof()) {
      const saved = saveWhy(store, taught.id, await io.ask(`${INDENT}${WHY_PROMPT}`), now);
      if (saved) await offerReasonRule(store, io, saved, INDENT, now);
    }
    const count = checked();
    io.print(`${INDENT}Saved. ${label}: ${count}${count < DAY3.minChecked ? ` of ${DAY3.minChecked}` : " checked"}`);
  }
  io.print("");
  io.print(`Checked ${done}.`);
  if (!done) return 0;
  const news = autoTurnOn(store, dir, now, { only: ui });
  for (const n of news) io.print(n.text);
  if (news.some((n) => n.ui === ui)) return done;
  const left = DAY3.minChecked - checked();
  const stuck = userOff(store, ui) ? `${label} stays off because you turned it off: personify on ${names[0]}` : stuckLine(row());
  if (stuck) io.print(stuck);
  else if (left > 0) io.print(`${label}: ${plural(left, "more example")} to go. Again: personify review --teach ${names[0]}`);
  return done;
}
