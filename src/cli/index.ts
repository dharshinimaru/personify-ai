#!/usr/bin/env node
/**
 * personify CLI (Track C).
 *
 * PERSONIFY_HOME is the .personify directory itself (DB, config, audit log, pidfile; same as the daemon).
 * It does not relocate agent configs such as ~/.claude.
 */
import { realpathSync } from "node:fs";
import { meCommand } from "../persona/me.js";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { auditCommand } from "./audit.js";
import { autoCommand } from "./auto.js";
import { modelCommand } from "./localModel.js";
import { disconnect } from "./disconnect.js";
import { makeEnv } from "./env.js";
import { forgetAll, forgetRepo } from "./forget.js";
import { forgetCommand } from "./forgetCmd.js";
import { printStatusLine } from "../statusline/line.js";
import { statusLineSetup } from "./statusLineCmd.js";
import { watchCommand } from "./watchCmd.js";
import { doctorCommand } from "./doctorCmd.js";
import { sessionAuditCommand } from "./sessionAuditCmd.js";
import { inboxLines } from "./inbox.js";
import { runInit } from "./init.js";
import { realLoginItem } from "./loginItem.js";
import { pauseCommand } from "./pauseCmd.js";
import { redlinesCommand } from "./redlinesCmd.js";
import { askShare, mayAskAfter, shareCommand } from "./shareCmd.js";
import { askPendingWhy, pendingQuestion } from "../persona/reason.js";
import { openSnapshotStore, openStore } from "../daemon/store.js";
import { existsSync } from "node:fs";
import type { CliEnv } from "./env.js";
import { replayCommand } from "./replayCmd.js";
import { evalCommand } from "./eval.js";
import { deepQuizCommand } from "./deepQuiz.js";
import { quizCommand } from "./quiz.js";
import { importReviewsCommand } from "./importReviews.js";
import { addAgentTool, mcpCommand, offerMcp } from "./mcp.js";
import { execFileSync } from "node:child_process";
import { readlinePrompter } from "./io.js";
import { confirmRule, forgottenRulesLines, listRulesLines, restoreRule } from "./rulesCmd.js";
import { statusLines } from "./status.js";
import { homeLines } from "../ui/home.js";
import { styleFor } from "../ui/style.js";
import { experimentCommand, latencyCommand, logCommand, reviewCommand, whyCommand } from "./v3Cmds.js";
import { trustCommand } from "./trustCmd.js";
import { switchCommand } from "../ui/switch.js";
import { settingsCommand } from "./settingsCmd.js";
import { hooksInstalled } from "./hooksState.js";
import { awayCommand, reportCommand } from "./away.js";
import { clearInbox } from "./inbox.js";
import { saveUserName, userName } from "../engine/localLlm.js";

/** What `personify --help` shows: the everyday commands. */
export const COMMANDS: Record<string, string> = {
  "(nothing)": "home: today, and how far along each kind is",
  init: "set up in 3 steps (--yes takes the recommended choices)",
  log: "what it did, or would have done, and why",
  audit: "everything it did in a session: audit · audit --list · audit 2 · audit --open",
  watch: "a live line for every call, for a spare terminal tab",
  doctor: "is it working? checks each part and says how to fix it",
  review: "tell it where it was right or wrong (`review --teach <kind>`: quick examples)",
  why: "the full reason for one call: why <number>",
  me: "how you decide, in plain words, from your own answers",
  "on / off": "let it act for one kind, or stop: on done · off all",
  redlines: "what it will never decide for you",
  share: "send usage numbers and redacted examples: share on | off | status | text on/off | --preview | --delete",
  settings: "turning on by itself: settings auto-on on|off",
  statusline: "the line under Claude Code: statusline add | off",
  forget: "drop a rule it learned, for good: forget 3 · forget the bash one",
  pause: "stay out of one repo: pause --repo <path>",
  disconnect: "disconnect your agents (keeps what it learned)",
};

/** `personify dev <cmd>`. They also still work without `dev`, so existing setups keep working. */
export const DEV_COMMANDS: Record<string, string> = {
  persona: "the same as `me`: how you decide, from your own records",
  status: "every kind; `status --details` for the numbers underneath",
  rules: "list rules; `rules confirm <code>`, `rules --forgotten`, `rules restore <number>`",
  forget: "delete one rule (`forget 3`), one repo's records (`forget --repo <name>`), or `forget --all [--yes]`",
  auto: "the older form of on / off: `auto on <type>`, `auto off <type>` (`auto --details` for the numbers)",
  eval: "per-kind accuracy and the pre-review estimate, on your own history (local; `--kinds` skips the older comparison, `--model` adds the local model)",
  experiment: "`experiment start [--by session|repo] | status | stop`: Personify on vs only watching",
  latency: "how long the consult takes at each hook",
  quiz: "8 to 10 short cases from your own work, about 5 minutes; `quiz --deep` is 100 choice questions, resumable (`--review` shows your last pick)",
  replay: "score your newest past permission prompts with the local model (rules from the older 70% only)",
  "import-reviews": "learn from your pull request reviews: `import-reviews --repo <owner/name>` (read-only, asks first)",
  mcp: "serve `judge` to your agent over stdio, so it can ask what you would do (read-only)",
  "agent-tool": "give your connected agents that tool (Claude Code is set up for you; shows the lines for the others)",
  model: "the local model that learns your rules: `model` checks it, `model set <name>` changes it",
  trust: "the dial per category (auto / ask / always me): `trust <category> auto|ask|me [--repo <name>]`",
  inbox: "what's waiting for you, what was answered for you; `inbox clear` empties the held list",
  report: "what happened while you were away: decided as you, needs you, caught (`--hours N`)",
  away: "`away on|off`: while you're away, deny and queue what needs you so the agent keeps going (default off)",
  signals: "count the signals in your history (corrections, done claims, questions, ...); read-only",
  name: "the name personify uses for you in messages to the agent: `name <your name>`",
};

function usage(commands: Record<string, string> = COMMANDS, head = "usage: personify <command>"): void {
  console.log(`${head}\n`);
  for (const [name, desc] of Object.entries(commands)) console.log(`  ${name.padEnd(15)} ${desc}`);
  if (commands === COMMANDS) console.log("\n  Everything else: personify dev");
}

const runClaude = (args: string[]): void => void execFileSync("claude", args, { stdio: "ignore", timeout: 30_000 });

/** Commands that never carry a question: they run inside an agent, ask their own, or are leaving. */
const QUIET = new Set(["init", "share", "statusline", "mcp", "watch", "disconnect", "forget", "help", "--help", "-h"]);

export function mayAskWhy(command: string, env: CliEnv, tty: boolean): boolean {
  if (!tty || QUIET.has(command) || !existsSync(env.dbPath)) return false;
  const store = openSnapshotStore(env.dbPath);
  try {
    return pendingQuestion(store) !== undefined;
  } finally {
    store.close();
  }
}

/** Installs from before sharing existed are asked once, after a command typed at a terminal. */
async function askOnce(command: string): Promise<void> {
  const env = makeEnv(homedir());
  const tty = process.stdin.isTTY === true && process.stdout.isTTY === true;
  // One question after a command, at most.
  const share = mayAskAfter(command, env, tty);
  if (!share && !mayAskWhy(command, env, tty)) return;
  const io = readlinePrompter();
  const store = share ? undefined : openStore(env.dbPath);
  try {
    io.print();
    if (store) await askPendingWhy(io, store);
    else await askShare(io, env);
  } finally {
    store?.close();
    io.close();
  }
}

export async function main(argv: string[]): Promise<number> {
  const code = await run(argv);
  try {
    await askOnce(argv[0] === "dev" ? (argv[1] ?? "help") : (argv[0] ?? "home"));
  } catch {
    /* the question must never fail the command that ran */
  }
  return code;
}

async function run(argv: string[]): Promise<number> {
  let [command = "home", ...rest] = argv;
  if (command === "dev") {
    const [sub, ...after] = rest;
    if (!sub || !(sub in DEV_COMMANDS)) {
      usage(DEV_COMMANDS, "usage: personify dev <command>");
      return !sub || sub === "help" || sub === "--help" ? 0 : 1;
    }
    [command, rest] = [sub, after];
  }
  const env = makeEnv(homedir());
  const print = (lines: string[]): void => void console.log(lines.join("\n"));

  switch (command) {
    case "init": {
      if (rest.some((a) => a !== "--yes" && a !== "--no-login-item")) {
        console.log("usage: personify init [--yes] [--no-login-item]");
        return 1;
      }
      const yes = rest.includes("--yes");
      const login = rest.includes("--no-login-item") ? {} : { loginItem: realLoginItem };
      const io = readlinePrompter();
      try {
        const mcp = async (agents: Parameters<typeof offerMcp>[1]): Promise<void> => addAgentTool(io, agents, runClaude);
        const onInterrupt = (stop: () => Promise<void>): (() => void) => {
          const handler = (): void => void stop();
          process.once("SIGINT", handler);
          return () => void process.off("SIGINT", handler);
        };
        const r = await runInit({ io, env, yes, mcp, onInterrupt, exit: (code) => process.exit(code), ...login });
        // Declining at a question is a normal exit; with --yes, not finishing is a failure.
        return yes && !r.completed ? 1 : 0;
      } finally {
        io.close();
      }
    }
    case "audit": {
      const r = sessionAuditCommand(rest, env);
      print(r.lines);
      return r.code;
    }
    case "statusline": {
      if (!rest.length) {
        await printStatusLine();
        return 0;
      }
      const r = statusLineSetup(rest, env);
      print(r.lines);
      return r.code;
    }
    case "watch":
      if (rest.some((a) => a !== "--once")) {
        console.log("usage: personify watch [--once]");
        return 1;
      }
      return watchCommand(env, { once: rest.includes("--once") });
    case "doctor": {
      const r = await doctorCommand(env);
      print(r.lines);
      return r.code;
    }
    case "me":
    case "persona": {
      const r = meCommand(env);
      print(r.lines);
      return r.code;
    }
    case "home":
      print(await homeLines(env, { style: styleFor() }));
      return 0;
    case "status":
      if (rest.some((a) => a !== "--details")) {
        console.log("usage: personify status [--details]");
        return 1;
      }
      print(rest.includes("--details") ? await statusLines(env) : await homeLines(env, { style: styleFor(), all: true }));
      return 0;
    case "rules": {
      if (rest[0] === "confirm") {
        const r = confirmRule(env, rest[1] ?? "");
        print(r.lines);
        return r.ok ? 0 : 1;
      }
      if (rest[0] === "restore") {
        const r = restoreRule(env, rest[1] ?? "");
        print(r.lines);
        return r.ok ? 0 : 1;
      }
      if (rest.length === 1 && rest[0] === "--forgotten") {
        print(["personify rules --forgotten", "", ...forgottenRulesLines(env)]);
        return 0;
      }
      if (rest.length > 0) {
        console.log("usage: personify rules [--forgotten | restore <id> | confirm <id>]");
        return 1;
      }
      print(["personify rules", "", ...listRulesLines(env)]);
      return 0;
    }
    case "share": {
      const r = await shareCommand(rest, env);
      if (r.notes.length) console.error(r.notes.join("\n"));
      print(r.lines);
      return r.code;
    }
    case "model": {
      const r = await modelCommand(rest, env);
      print(r.lines);
      return r.code;
    }
    case "redlines": {
      const io = readlinePrompter();
      try {
        return (await redlinesCommand(env, io)).code;
      } finally {
        io.close();
      }
    }
    case "replay": {
      const r = await replayCommand(rest, env);
      print(r.lines);
      return r.code;
    }
    case "eval": {
      const r = await evalCommand(rest, env);
      print(r.lines);
      return r.code;
    }
    case "quiz":
    case "import-reviews": {
      const io = readlinePrompter();
      try {
        if (command === "quiz" && rest.includes("--review") && !rest.includes("--deep")) {
          io.print("usage: personify quiz --deep [--review]");
          return 1;
        }
        return command === "quiz" ? (rest.includes("--deep") ? await deepQuizCommand(env, io, undefined, { review: rest.includes("--review") }) : await quizCommand(env, io)) : await importReviewsCommand(rest, env, io);
      } finally {
        io.close();
      }
    }
    case "mcp":
      return mcpCommand(rest, env);
    case "agent-tool": {
      const io = readlinePrompter();
      try {
        await offerMcp(io, hooksInstalled(env), runClaude);
        return 0;
      } finally {
        io.close();
      }
    }
    case "why": {
      const r = whyCommand(rest, env);
      print(r.lines);
      return r.code;
    }
    case "log": {
      const r = logCommand(rest, env);
      print(r.lines);
      return r.code;
    }
    case "review": {
      const io = readlinePrompter();
      try {
        return await reviewCommand(rest, env, io);
      } finally {
        io.close();
      }
    }
    case "experiment": {
      const r = experimentCommand(rest, env);
      print(r.lines);
      return r.code;
    }
    case "latency": {
      const r = latencyCommand(env);
      print(r.lines);
      return r.code;
    }
    case "name": {
      const name = rest.join(" ").trim();
      if (name) saveUserName(name, { dir: env.personifyDir });
      print([`personify will call you "${userName({ dir: env.personifyDir })}" in messages to the agent.`]);
      return 0;
    }
    case "signals": {
      const r = await auditCommand(env);
      print(r.lines);
      return r.code;
    }
    case "on":
    case "off": {
      const r = switchCommand(command, rest, env);
      print(r.lines);
      return r.code;
    }
    case "settings": {
      const r = settingsCommand(rest, env);
      print(r.lines);
      return r.code;
    }
    case "auto": {
      const [sub, ...after] = rest;
      if (sub === undefined) {
        print(await homeLines(env, { style: styleFor(), all: true }));
        return 0;
      }
      const r = sub === "on" || sub === "off" ? switchCommand(sub, after, env, true) : autoCommand(rest.filter((a) => a !== "--details"), env);
      print(r.lines);
      return r.code;
    }
    case "pause": {
      const r = pauseCommand(rest, env);
      print(r.lines);
      return r.code;
    }
    case "inbox":
      print(rest[0] === "clear" ? clearInbox(env) : inboxLines(env));
      return 0;
    case "away": {
      const r = awayCommand(rest, env);
      print(r.lines);
      return r.code;
    }
    case "trust": {
      const r = trustCommand(rest, env);
      print(r.lines);
      return r.code;
    }
    case "report": {
      const r = reportCommand(rest, env);
      print(r.lines);
      return r.code;
    }
    case "disconnect": {
      console.log("personify disconnect\n");
      const r = await disconnect(env, undefined, realLoginItem);
      print(r.lines);
      return r.failures > 0 ? 1 : 0;
    }
    case "forget": {
      if (rest.includes("--all")) {
        const io = readlinePrompter();
        try {
          const r = await forgetAll(env, io, { yes: rest.includes("--yes"), login: realLoginItem });
          print(r.lines);
          return r.wiped || r.lines.some((l) => l.includes("Cancelled")) ? 0 : 1;
        } finally {
          io.close();
        }
      }
      const repoAt = rest.findIndex((a) => a === "--repo" || a.startsWith("--repo="));
      if (repoAt !== -1) {
        const flag = rest[repoAt]!;
        const name = flag.includes("=") ? flag.slice("--repo=".length) : (rest[repoAt + 1] ?? "");
        const io = readlinePrompter();
        try {
          const r = await forgetRepo(env, io, name.startsWith("--") ? "" : name, { yes: rest.includes("--yes") });
          print(r.lines);
          return r.deleted || r.lines.some((l) => l.includes("Cancelled")) ? 0 : 1;
        } finally {
          io.close();
        }
      }
      const io = readlinePrompter();
      try {
        const r = await forgetCommand(env, io, rest.filter((a) => !a.startsWith("--")));
        print(r.lines);
        return r.ok ? 0 : 1;
      } finally {
        io.close();
      }
    }
    default: {
      const asked = command === "help" || command === "--help" || command === "-h";
      if (!asked) console.log(`There's no command "${command}". These are the everyday ones:\n`);
      usage();
      return asked ? 0 : 1;
    }
  }
}

// realpath: `npm link` runs us through a symlink, and import.meta.url is the resolved path.
function isEntryPoint(): boolean {
  try {
    return process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}
/** What happened, and the one command to run next. The stack only with --debug. */
export function errorLines(err: unknown, argv: string[], debug: boolean): string[] {
  const what = err instanceof Error ? err.message : "something unexpected went wrong";
  const again = ["personify", ...argv, "--debug"].join(" ");
  return debug && err instanceof Error && err.stack ? [err.stack] : [`personify: that didn't work: ${what}`, `To see the details, run: ${again}`];
}

const isEntry = isEntryPoint();
if (isEntry) {
  const debug = process.argv.includes("--debug");
  const argv = process.argv.slice(2).filter((a) => a !== "--debug");
  main(argv).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(errorLines(err, argv, debug).join("\n"));
      process.exit(1);
    },
  );
}
