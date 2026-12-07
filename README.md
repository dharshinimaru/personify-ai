# personify-ai (alpha)

> **Alpha.** Tested by one developer on one Mac. Expect rough edges, and please report them.

Personify learns how you decide, from your own history with your coding agents, and takes the decisions that stall your work: the question an agent asks while you're away, the change you'd send back, the "done" that isn't. It only acts on a kind of decision after it has proven it decides the way you do. Everything runs on your machine.

Works with **Claude Code**, **Cursor** and **Codex**.

## How it works

1. **Learn.** With your consent, it reads your past Claude Code sessions on your machine and finds the moments you approved, refused, corrected or answered an agent.
2. **Shadow.** Hooks in your agents let it guess silently. You still decide everything, and it keeps score.
3. **Earn.** Each kind of decision becomes *ready* only when it has seen at least 50 of your answers, would have acted at least 20 times, was right on at least 90% of those, has 10 cases you decided live, and none of the last 10 were wrong. The three new decisions below also need a calibration error under 0.05: "90% sure" has to mean right 9 times in 10.
4. **Act.** You turn a ready one on with `personify auto on <type>` (add `--repo <name>` for one repo). Stop, correct or reverse something it did, and that type goes straight back to asking you.

### What it can decide

| Decision | While in shadow | Once you turn it on |
| --- | --- | --- |
| **Permission prompts** (`ask_or_proceed`, `file_placement`, `library_choice`, `scope`) | guesses your answer | approves the ones it's confident you would |
| **The agent's questions** (`question:<category>`) | guesses which option you'd pick | answers the agent with your usual choice and says what that's based on |
| **Work you'd reject** (`objection:<category>`) | scores each edit or command | stops it before it happens and quotes your rule |
| **Your idea of done** (`done_ness`) | scores each "done" | sends the agent back once, with your rules for finished work |

The last three work with Claude Code only. It only stops work or sends a "done" back when it can quote a rule of yours, and never twice for the same thing. A separate checklist from your "done means" rules still asks the agent to verify once before finishing.

### While you're away

You count as away after 10 minutes without a message (`personify away --minutes N`). `personify report` shows what happened: **decided as you** (with the evidence), **needs you**, and **caught**. The same summary appears with your first message back, and you get one desktop notification when the agent finishes.

`personify away on` (off by default) keeps the agent working. While you're away, anything that would have waited for you is denied, not run, with a note telling the agent to carry on with something else. It's queued, and `personify inbox` shows that queue first.

### What you want to be asked about

At setup it reads the permission lists you already gave Claude Code, Cursor and Codex, and shows one dial per category: **auto** (may earn it with fewer samples), **ask** (the normal bar) or **always me**. Anything your settings say to ask about or deny is never answered for you. Change a dial with `personify trust`.

## Requirements

- macOS (Linux is untested)
- Node.js 20 or newer (tested on Node 24)
- [Ollama](https://ollama.com) with the `qwen3.5:4b` model (about 4 GB)

## Install

```bash
ollama pull qwen3.5:4b
npm i -g personify-ai
personify init
```

`personify init` walks you through seven steps: detect your agents, consent, learn from your history, review the rules it learned, set red lines, replay recent prompts to check itself, and connect hooks. Nothing is read before you agree, and nothing is changed before you say yes.

## What it never decides for you

- **Credential access:** keychain, `~/.ssh`, `.env` files and tokens. Always on.
- **Red lines you choose:** deleting files, force push, database migrations, and any paths you protect (for example `db/schema.sql` or `**/migrations/**`). Change them any time with `personify redlines`.
- **Destructive actions** are never auto-answered, whatever your history says.
- **Anything that spends money, sends messages or touches external services**, and any question that would add work.
- Questions about credentials or destructive steps.

When Personify is unsure, it asks. When its daemon or model is down, hooks step aside and your agent asks you as usual.

## Privacy

- Everything lives under `~/.personify`. The daemon listens on `127.0.0.1` only.
- The model runs locally through Ollama. Nothing is uploaded, to us or anyone.
- It keeps short, redacted decision records and rules, never raw code or raw prompt text.
- It never reads `.env*` files, credentials, keys, `~/.ssh`, `~/.aws`, agent auth files, shell history or browser data.
- Every file read and model call is logged in `~/.personify/audit.log`.

## Commands

| Command | What it does |
| --- | --- |
| `personify init` | Set up, or re-run setup |
| `personify status` | What's connected, what it learned, progress toward each type being ready |
| `personify inbox` | What's held for you, what it answered, and its guesses next to your answers; `inbox clear` |
| `personify rules` | Rules it learned; `rules confirm <id>` to confirm one |
| `personify redlines` | View and change red lines |
| `personify auto` | Which types are ready; `auto on <type>` / `auto off <type>` |
| `personify trust` | The dial per category: auto, ask or always me |
| `personify report` | What happened while you were away |
| `personify away on` / `off` | Deny and queue what needs you while you're away |
| `personify name <name>` | What it calls you in messages to the agent (default "the user") |
| `personify audit` | Count the signals in your history (read-only) |
| `personify replay` | Score your recent past prompts and turns with the local model; `--dry-run` writes nothing |
| `personify model` | Check the local model; `model set <name>` to change it |
| `personify pause --repo <path>` | Ignore one repo (or add a `.personify-off` file to it) |
| `personify disconnect` | Remove hooks and stop the daemon (keeps your data) |
| `personify forget` | Delete one rule, one repo's data (`--repo <name>`), or everything (`--all`) |

## Uninstall

```bash
personify disconnect        # remove hooks, stop the daemon, remove start-at-login
personify forget --all      # delete everything in ~/.personify
npm rm -g personify-ai
ollama rm qwen3.5:4b        # optional
```

## Known limits

- **The model alone is weak.** On its own, the local model gives most prompts a similar low score. Most of the judgment today comes from your own approval history for each kind of action, so new kinds of actions get asked about until it has seen enough of them.
- **The new decisions have little data yet.** Most histories hold only a handful of rejected results or answered questions, so the done check, answering and catching work will stay in shadow for a while.
- **Slow checks step aside.** On the test Mac the done and rejected-work checks took about 3 seconds, which is also their time limit. When one is late, the agent carries on as if Personify weren't there.
- **Rules come from your corrections and refusals.** If you rarely say no, it learns few rules. That's expected.
- **One tester so far.** The alpha exists to change that.

## License

Apache-2.0
