/** `personify share on|off|status|text on|text off|--preview|--delete`, and the two questions that turn sharing on. */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { openSnapshotStore } from "../daemon/store.js";
import { ago } from "../ui/ago.js";
import { buildPayload } from "../share/build.js";
import { deleteShared, nextPayload, nextSendAt, SEND_EVERY_MS, type SendDeps } from "../share/send.js";
import { envOptOut, needsAsking, needsTextAsk, readShare, setText, sharingOn, textOn, turnOff, turnOn } from "../share/state.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";

export const SHARE_QUESTION = [
  "Help improve Personify?",
  "Sends usage numbers and redacted examples once a day. Never code, prompts,",
  "file names, repo names or keys. See it: personify share --preview",
  "",
];

export const TEXT_QUESTION = [
  "Also share your short explanations?",
  "Your own words when you say why (scrubbed of code, names, paths and secrets on this Mac first).",
  "",
];

export const USAGE = "usage: personify share on|off|status|text on|text off|--preview|--delete";

/** "Sharing: on", for doctor and the details screen. */
export const sharingLine = (env: CliEnv, processEnv: NodeJS.ProcessEnv = process.env): string =>
  sharingOn(readShare(env.personifyDir)) && !envOptOut(processEnv) ? "Sharing: on" : "Sharing: off";

interface AskOptions {
  yes?: boolean;
  now?: Date;
  processEnv?: NodeJS.ProcessEnv;
}

/** One yes/no with the highlight on yes. undefined = no answer (input ended), which is never consent. */
async function yesNo(io: Prompter, intro: string[], yesLabel: string, noLabel: string, typed: string, yes: boolean): Promise<boolean | undefined> {
  if (yes) {
    for (const l of intro) io.print(l);
    return true;
  }
  if (io.select) {
    return io.select({
      intro,
      options: [
        { label: yesLabel, value: true, key: "y" },
        { label: noLabel, value: false, key: "n" },
      ],
    });
  }
  for (const l of intro) io.print(l);
  const answer = await io.confirm(typed, true);
  return io.eof() ? undefined : answer;
}

/** The second question, for their own words. Only ever after a yes to the first. */
async function askText(io: Prompter, env: CliEnv, opts: AskOptions): Promise<"on" | "off" | undefined> {
  const answer = await yesNo(io, TEXT_QUESTION, "Yes, share them", "No, keep them on this Mac", "Share them?", opts.yes === true);
  if (answer === undefined) return undefined;
  setText(env.personifyDir, answer, opts.now);
  io.print(answer ? `Your explanations: shared, scrubbed first${opts.yes ? " (--yes takes the recommended answer)" : ""}. Keep them here instead: personify share text off` : "Your explanations: kept on this Mac. Change your mind: personify share text on");
  return answer ? "on" : "off";
}

/**
 * The questions. Enter is yes; closed input records nothing, so nothing is sent and it is asked another
 * time. `yes` (init --yes) takes the recommended answers without waiting. Someone who said yes before the
 * second question existed is asked only that one.
 */
export async function askShare(io: Prompter, env: CliEnv, opts: AskOptions = {}): Promise<"on" | "off" | undefined> {
  const dir = env.personifyDir;
  if (envOptOut(opts.processEnv) || !(opts.yes || io.interactive)) return undefined;
  if (!needsAsking(readShare(dir))) return needsTextAsk(readShare(dir)) ? askText(io, env, opts) : undefined;
  const answer = await yesNo(io, SHARE_QUESTION, "Yes, share", "No", "Share?", opts.yes === true);
  if (answer === undefined) return undefined;
  if (!answer) {
    turnOff(dir, opts.now);
    io.print("Sharing: off. Nothing is sent. Change your mind: personify share on");
    return "off";
  }
  turnOn(dir, opts.now);
  io.print(`Sharing: on${opts.yes ? " (--yes takes the recommended answer)" : ""}. Turn it off: personify share off`);
  io.print();
  await askText(io, env, opts);
  return "on";
}

/** Commands that never carry the question: they run inside an agent, ask their own, or are leaving. */
const NO_QUESTION = new Set(["init", "share", "statusline", "mcp", "watch", "disconnect", "forget", "help", "--help", "-h"]);

export function mayAskAfter(command: string, env: CliEnv, tty: boolean, processEnv: NodeJS.ProcessEnv = process.env): boolean {
  const s = readShare(env.personifyDir);
  return tty && !NO_QUESTION.has(command) && !envOptOut(processEnv) && existsSync(env.dbPath) && (needsAsking(s) || needsTextAsk(s));
}

const when = (at: Date, now: Date): string => (at.getTime() <= now.getTime() ? "as soon as the background service runs it" : `after ${at.toISOString().slice(0, 16).replace("T", " ")} UTC`);

function statusLines(env: CliEnv, now: Date, processEnv: NodeJS.ProcessEnv): string[] {
  const dir = env.personifyDir;
  const s = readShare(dir);
  const out = envOptOut(processEnv);
  const lines = [sharingLine(env, processEnv)];
  if (out) lines.push(`  ${out} is set here, so nothing is asked or sent.`);
  else if (!s) lines.push("  You haven't been asked yet. Nothing is sent. Turn it on: personify share on");
  if (sharingOn(s) && !out) {
    const next = nextSendAt(dir);
    lines.push(`  Your explanations: ${textOn(s) ? "shared, scrubbed first" : needsTextAsk(s) ? "not asked yet, kept on this Mac" : "kept on this Mac"}`);
    lines.push(`  Last sent:  ${s!.lastSentAt ? ago(s!.lastSentAt, now) : "never"}`);
    lines.push(`  Next send:  ${next ? when(next, now) : "within a day"}`);
  } else if (s?.lastSentAt) lines.push(`  Last sent:  ${ago(s.lastSentAt, now)}`);
  if (s?.installId) lines.push(`  Install id: ${s.installId}`);
  lines.push("", "  See what's sent: personify share --preview");
  if (s?.installId) lines.push("  Delete what was sent: personify share --delete");
  return lines;
}

export interface ShareCmd {
  /** For the screen. */
  lines: string[];
  /** Notes that go to stderr, so `share --preview` is exactly the JSON. */
  notes: string[];
  code: number;
}

export async function shareCommand(args: string[], env: CliEnv, deps: SendDeps = {}): Promise<ShareCmd> {
  const now = deps.now ?? new Date();
  const processEnv = deps.processEnv ?? process.env;
  const out = (lines: string[], code = 0, notes: string[] = []): ShareCmd => ({ lines, notes, code });
  const [sub = "status"] = args;
  const dir = env.personifyDir;
  if (sub === "text") {
    if (args.length !== 2 || (args[1] !== "on" && args[1] !== "off")) return out([USAGE], 1);
    const why = envOptOut(processEnv);
    if (args[1] === "on" && why) return out([`Sharing stays off: ${why} is set here.`], 1);
    if (!sharingOn(readShare(dir))) return args[1] === "on" ? out(["Sharing is off. Turn it on first: personify share on"], 1) : out(["Your explanations: kept on this Mac. Sharing is off."]);
    setText(dir, args[1] === "on", now);
    return out(
      args[1] === "on"
        ? ["Your explanations: shared from now on, scrubbed of code, names, paths and secrets first.", "  See it: personify share --preview", "  Stop: personify share text off"]
        : ["Your explanations: kept on this Mac. None are waiting to be sent.", ...(readShare(dir)?.lastSentAt ? ["  Delete what was already sent (everything): personify share --delete"] : [])],
    );
  }
  if (args.length > 1) return out([USAGE], 1);
  switch (sub) {
    case "status":
      return out(statusLines(env, now, processEnv));
    case "on": {
      const why = envOptOut(processEnv);
      if (why) return out([`Sharing stays off: ${why} is set here.`], 1);
      turnOn(dir, now);
      return out(["Sharing: on. Only what happens from now on is sent, once a day.", "  See it: personify share --preview", "  Turn it off: personify share off"]);
    }
    case "off":
      turnOff(dir, now);
      return out(["Sharing: off. Nothing more is sent, and what was waiting to be sent is gone.", ...(readShare(dir)?.installId ? ["  Delete what was already sent: personify share --delete"] : [])]);
    case "--delete": {
      const r = await deleteShared(env, deps);
      if (r === "nothing") return out(["Sharing: off. Nothing was ever shared from this install, so there is nothing to delete."]);
      if (r === "deleted") return out(["Sharing: off. The server confirmed it deleted everything sent under your install id."]);
      return out(["Sharing: off, but the server couldn't be reached, so nothing is confirmed deleted yet.", "  Try again later: personify share --delete"], 1);
    }
    case "--preview": {
      if (!existsSync(env.dbPath)) return out(["Nothing here yet. Run `personify init`."], 1);
      const store = openSnapshotStore(env.dbPath);
      try {
        const real = envOptOut(processEnv) ? undefined : nextPayload(store, env, now);
        if (real) return out([JSON.stringify(real, null, 2)], 0, ["This is what the next send would contain. Nothing was sent by looking."]);
        // Off: an example from the last day, under a blank id, so you can see the shape before saying yes.
        const example = buildPayload({ store, env, now, state: { installId: "00000000-0000-4000-8000-000000000000", salt: randomBytes(32).toString("hex"), enabledAt: new Date(now.getTime() - SEND_EVERY_MS).toISOString() } }).batches[0]!;
        return out([JSON.stringify(example, null, 2)], 0, ["Sharing is off: nothing is sent. This is an example made from your last 24 hours.", "If you turn it on, only what happens after that is ever sent."]);
      } finally {
        store.close();
      }
    }
    default:
      return out([USAGE], 1);
  }
}
