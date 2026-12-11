/** `personify share on|off|status|--preview|--delete`, and the one question that turns it on. */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { openSnapshotStore } from "../daemon/store.js";
import { ago } from "../ui/ago.js";
import { buildPayload } from "../share/build.js";
import { deleteShared, nextPayload, nextSendAt, SEND_EVERY_MS, type SendDeps } from "../share/send.js";
import { envOptOut, needsAsking, readShare, sharingOn, turnOff, turnOn } from "../share/state.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";

export const SHARE_QUESTION = [
  "Help improve Personify?",
  "Sends usage numbers and redacted examples once a day. Never code, prompts,",
  "file names, repo names or keys. See it: personify share --preview",
  "",
];

export const USAGE = "usage: personify share on|off|status|--preview|--delete";

/** "Sharing: on", for doctor and the details screen. */
export const sharingLine = (env: CliEnv, processEnv: NodeJS.ProcessEnv = process.env): string =>
  sharingOn(readShare(env.personifyDir)) && !envOptOut(processEnv) ? "Sharing: on" : "Sharing: off";

/**
 * The question. Enter is yes; closed input records nothing, so nothing is sent and it is asked another
 * time. `yes` (init --yes) takes the recommended answer without waiting.
 */
export async function askShare(io: Prompter, env: CliEnv, opts: { yes?: boolean; now?: Date; processEnv?: NodeJS.ProcessEnv } = {}): Promise<"on" | "off" | undefined> {
  const dir = env.personifyDir;
  if (envOptOut(opts.processEnv) || !needsAsking(readShare(dir)) || !(opts.yes || io.interactive)) return undefined;
  let answer: boolean | undefined;
  if (opts.yes) {
    for (const l of SHARE_QUESTION) io.print(l);
    answer = true;
  } else if (io.select) {
    answer = await io.select({
      intro: SHARE_QUESTION,
      options: [
        { label: "Yes, share", value: true, key: "y" },
        { label: "No", value: false, key: "n" },
      ],
    });
  } else {
    for (const l of SHARE_QUESTION) io.print(l);
    answer = await io.confirm("Share?", true);
    if (io.eof()) answer = undefined;
  }
  if (answer === undefined) return undefined;
  if (!answer) {
    turnOff(dir, opts.now);
    io.print("Sharing: off. Nothing is sent. Change your mind: personify share on");
    return "off";
  }
  turnOn(dir, opts.now);
  io.print(`Sharing: on${opts.yes ? " (--yes takes the recommended answer)" : ""}. Turn it off: personify share off`);
  return "on";
}

/** Commands that never carry the question: they run inside an agent, ask their own, or are leaving. */
const NO_QUESTION = new Set(["init", "share", "statusline", "mcp", "watch", "disconnect", "forget", "help", "--help", "-h"]);

export function mayAskAfter(command: string, env: CliEnv, tty: boolean, processEnv: NodeJS.ProcessEnv = process.env): boolean {
  return tty && !NO_QUESTION.has(command) && !envOptOut(processEnv) && existsSync(env.dbPath) && needsAsking(readShare(env.personifyDir));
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
  if (args.length > 1) return out([USAGE], 1);
  const dir = env.personifyDir;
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
