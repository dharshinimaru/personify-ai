#!/usr/bin/env node
/**
 * personify CLI (Track C).
 *
 * PERSONIFY_HOME is the .personify directory itself (DB, config, audit log, pidfile; same as the daemon).
 * It does not relocate agent configs such as ~/.claude.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { auditCommand } from "./audit.js";
import { autoCommand } from "./auto.js";
import { modelCommand } from "./localModel.js";
import { disconnect } from "./disconnect.js";
import { makeEnv } from "./env.js";
import { forgetAll, forgetRepo, forgetRule } from "./forget.js";
import { inboxLines } from "./inbox.js";
import { runInit } from "./init.js";
import { realLoginItem } from "./loginItem.js";
import { pauseCommand } from "./pauseCmd.js";
import { redlinesCommand } from "./redlinesCmd.js";
import { replayCommand } from "./replayCmd.js";
import { evalCommand } from "./eval.js";
import { deepQuizCommand } from "./deepQuiz.js";
import { quizCases, quizCommand, runQuiz } from "./quiz.js";
import { importReviewsCommand } from "./importReviews.js";
import { loadHistory } from "./history.js";
import { mcpCommand, offerMcp } from "./mcp.js";
import { execFileSync } from "node:child_process";
import type { Store } from "../daemon/store.js";
import { readlinePrompter } from "./io.js";
import { confirmRule, listRulesLines } from "./rulesCmd.js";
import { statusLines } from "./status.js";
import { trustCommand } from "./trustCmd.js";
import { awayCommand, reportCommand } from "./away.js";
import { clearInbox } from "./inbox.js";
import { saveUserName, userName } from "../engine/localLlm.js";

const COMMANDS: Record<string, string> = {
  init: "set up in 5 steps; `--yes` takes the recommended choices, `--no-login-item` skips start-at-login",
  status: "how close it is to helping, what it learned, what's connected",
  rules: "list rules (id, strength, scope, active); `rules confirm <id>` to confirm one",
  inbox: "what's waiting for you, what was answered for you; `inbox clear` empties the held list",
  report: "what happened while you were away: decided as you, needs you, caught (`--hours N`)",
  away: "`away on|off`: while you're away, deny and queue what needs you so the agent keeps going (default off)",
  forget: "delete one rule (`forget <id>`), one repo's decisions and rules (`forget --repo <name>`), or `forget --all [--yes]` to wipe everything",
  auto: "what personify could decide for you; `auto on <type>` / `auto off <type>`",
  trust: "the dial per category (auto / ask / always me): `trust <category> auto|ask|me [--repo <name>]`",
  replay: "score your newest past permission prompts with the local model (rules from the older 70% only)",
  eval: "Personify against an agent with a notes file, on your newest past decisions (local, takes a while)",
  quiz: "8 to 10 short cases from your own work, about 5 minutes; `quiz --deep` is 100 choice questions, resumable (`--review` shows your last pick)",
  "import-reviews": "learn from your pull request reviews: `import-reviews --repo <owner/name>` (read-only, asks first)",
  mcp: "serve `judge` to your agent over stdio, so it can ask what you would do (read-only)",
  redlines: "view and change red lines (things personify never decides for you), without re-running init",
  audit: "count the signals in your history (corrections, done claims, questions, ...); read-only",
  model: "the local model that learns your rules: `model` checks it, `model set <name>` changes it",
  name: "the name personify uses for you in messages to the agent: `name <your name>`",
  pause: "`pause --repo <path>`: personify answers allow and logs nothing for that repo (or add a .personify-off file)",
  disconnect: "remove personify hooks and stop the daemon (keeps your data)",
};

function usage(): void {
  console.log("usage: personify <command>\n");
  for (const [name, desc] of Object.entries(COMMANDS)) console.log(`  ${name.padEnd(11)} ${desc}`);
}

export async function main(argv: string[]): Promise<number> {
  const [command = "help", ...rest] = argv;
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
        const quiz = async (store: Store, roots: string[]): Promise<void> => void (await runQuiz(store, io, quizCases(store, await loadHistory(env, roots).catch(() => []), roots)));
        const mcp = (agents: Parameters<typeof offerMcp>[1]): Promise<void> => offerMcp(io, agents, (args) => void execFileSync("claude", args, { stdio: "ignore", timeout: 30_000 }));
        const r = await runInit({ io, env, yes, quiz, mcp, ...login });
        // Declining at a question is a normal exit; with --yes, not finishing is a failure.
        return yes && !r.completed ? 1 : 0;
      } finally {
        io.close();
      }
    }
    case "status":
      print(await statusLines(env));
      return 0;
    case "rules": {
      if (rest[0] === "confirm") {
        const r = confirmRule(env, rest[1] ?? "");
        print(r.lines);
        return r.ok ? 0 : 1;
      }
      if (rest.length > 0) {
        console.log("usage: personify rules [confirm <id>]");
        return 1;
      }
      print(["personify rules", "", ...listRulesLines(env)]);
      return 0;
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
    case "name": {
      const name = rest.join(" ").trim();
      if (name) saveUserName(name, { dir: env.personifyDir });
      print([`personify will call you "${userName({ dir: env.personifyDir })}" in messages to the agent.`]);
      return 0;
    }
    case "audit": {
      const r = await auditCommand(env);
      print(r.lines);
      return r.code;
    }
    case "auto": {
      const r = autoCommand(rest, env);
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
      const r = forgetRule(env, rest.find((a) => !a.startsWith("-")) ?? "");
      print(r.lines);
      return r.ok ? 0 : 1;
    }
    default:
      usage();
      return command === "help" || command === "--help" || command === "-h" ? 0 : 1;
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
const isEntry = isEntryPoint();
if (isEntry) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(`personify: ${err instanceof Error ? err.message : "unexpected error"}`);
      process.exit(1);
    },
  );
}
