# personify-ai (alpha)

> **Alpha.** Tested by one developer on one Mac. Expect rough edges, and please report them.

Personify learns how you answer your coding agents' permission prompts, from your own history. It answers the routine ones for you only after it has proven it decides the way you do, and it always asks you about the rest. Everything runs on your machine.

Works with **Claude Code**, **Cursor** and **Codex**.

## How it works

1. **Learn.** With your consent, it reads your past Claude Code sessions on your machine and finds the moments you approved, refused or corrected an agent.
2. **Shadow.** Hooks in your agents let it guess every prompt silently. You still answer everything, and it keeps score.
3. **Earn.** A type of decision becomes *ready* only when it has seen at least 50 of your answers, would have answered at least 20 of them, was right on at least 90% of those, has 10 prompts you answered live, and none of the last 10 were wrong.
4. **Act.** You turn a ready type on with `personify auto on <type>`. It answers the prompts it's confident about and asks you about the rest. Stop or correct one of its answers, and that type goes straight back to asking you.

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
- **Questions to you** from the agent are never answered for you.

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
| `personify inbox` | What it answered for you, what it would have answered, and its guesses next to your answers |
| `personify rules` | Rules it learned; `rules confirm <id>` to confirm one |
| `personify redlines` | View and change red lines |
| `personify auto` | Which types are ready; `auto on <type>` / `auto off <type>` |
| `personify replay` | Score your recent past prompts with the local model to check it |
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
- **Permission prompts only, for now.** Other decision types (library choices, scope, "is this done") rarely get labels yet.
- **Rules come from your corrections and refusals.** If you rarely say no, it learns few rules. That's expected.
- **One tester so far.** The alpha exists to change that.

## License

Apache-2.0
