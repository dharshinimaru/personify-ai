# personify-ai (alpha)

> **Alpha.** Tested by one developer on one Mac. Expect rough edges, and please report them.

Personify learns how you decide, from your own history with your coding agents, and takes the decisions that stall your work: the question an agent asks while you're away, the change you'd send back, the "done" that isn't. It only acts on a kind of decision after it has proven it decides the way you do. Everything runs on your machine.

Works with **Claude Code**, **Cursor** and **Codex**.

## How it works

1. **Learn.** With your consent, it reads your past Claude Code sessions on your machine and finds the moments you approved, refused, corrected or answered an agent.
2. **Watch.** Hooks in your agents let it guess silently. You still decide everything, and it keeps score.
3. **Earn.** Each kind of decision becomes *ready* only when it has seen at least 50 of your answers, would have acted at least 20 times, was right on at least 90% of those, has 10 cases you decided live, and none of the last 10 were wrong. It also needs a calibration error under 0.05: "90% sure" has to mean right 9 times in 10.
4. **Act.** You turn a ready one on with `personify auto on <type>` (add `--repo <name>` for one repo). Stop, correct or reverse something it did, and that type goes straight back to asking you. A type you turned on stays on if its calibration slips later; `personify status` warns you instead.

`personify status` also shows your **rework rate**: the share of agent turns that changed files which you then edited or reverted, this week against the four weeks before.

It also notices when you change a file right after the agent edited it. It keeps the path and a count, never the content. The same kind of rewrite three times becomes a proposed rule. (Formatters that rewrite files can look the same.)

### What it can decide

| Decision | While it watches | Once you turn it on |
| --- | --- | --- |
| **Permission prompts** (`ask_or_proceed`, `file_placement`, `library_choice`, `scope`) | guesses your answer | approves the ones it's confident you would |
| **The agent's questions** (`question:<category>`) | guesses which option you'd pick | answers the agent with your usual choice and says what that's based on |
| **Work you'd reject** (`objection:<category>`) | scores each edit or command | stops it before it happens and quotes your rule |
| **Your idea of done** (`done_ness`) | scores each "done" | sends the agent back once, with your rules for finished work |
| **The agent's changes** (`work_check`) | after a turn that changed files, scores whether you'd edit or revert them | sends the agent back once, with your record for those folders and your rules |

The last four act in Claude Code only. It only stops work or sends a "done" back when it can quote a rule of yours, and never twice for the same thing. It sends changes back only for folders where you have edited or reverted the agent's work at least three times. A separate checklist from your "done means" rules still asks the agent to verify once before finishing.

### While you're away

You count as away after 10 minutes without a message (`personify away --minutes N`). `personify report` shows what happened: **decided as you** (with the evidence), **needs you**, and **caught**. The same summary appears with your first message back, and you get one desktop notification when the agent finishes.

`personify away on` (off by default) keeps the agent working. While you're away, anything that would have waited for you is denied, not run, with a note telling the agent to carry on with something else. It's queued, and `personify inbox` shows that queue first.

### What you want to be asked about

At setup it reads the permission lists you already gave Claude Code, Cursor and Codex, and sets one dial per category from them: **auto** (may earn it with fewer samples), **ask** (the normal bar) or **always me**. Anything your settings say to ask about or deny is never answered for you. See and change the dials with `personify trust`.

## Requirements

- macOS (Linux is untested)
- Node.js 20 or newer (tested on Node 24)
- [Ollama](https://ollama.com) with the `qwen3.5:4b` model (about 4 GB)

## Install

1. **Get the local model.** Personify's model runs on your machine through [Ollama](https://ollama.com). Install Ollama first, then pull the model.

   ```bash
   ollama pull qwen3.5:4b
   ```

2. **Install Personify.** From npm, as a global command.

   ```bash
   npm i -g personify-ai
   ```

   If npm says `EACCES`, give npm a folder you own, then try again. Add the second line to your shell profile too (`~/.zshrc`).

   ```bash
   npm config set prefix ~/.npm-global
   export PATH="$HOME/.npm-global/bin:$PATH"
   ```

3. **Set it up.** Five steps: check your setup, choose what it learns from, see what it learned, set your red lines, connect. Nothing is read before you choose, and nothing is changed before you say yes.

   ```bash
   personify init
   ```

   `personify init --yes` takes the recommended choices without asking: every repo with history, the default red lines, and every agent it finds. It still prints what it reads and what it did, and on macOS it starts itself at login (`--no-login-item` skips that).

4. **Let it earn your trust.** It starts by watching and acts on nothing. Check its progress anytime.

   ```bash
   personify status
   ```

## What to expect

It watches before it helps. That wait is the point: it only acts once it has proven it decides like you.

| When | What happens |
| --- | --- |
| **Today: set up** | A few minutes, plus the one-time 4 GB model download. You pick which repos it may learn from, and it reads your Claude Code history. |
| **Next few sessions: it watches** | You answer prompts as usual. It guesses each one silently and keeps score. `personify status` shows how close it is. |
| **When it's proven: you get a notification** | With Claude Code history, as few as 10 live prompts. Without, about 50. It needs 90%+ accuracy and no recent misses. |
| **You decide: turn it on** | Run `personify auto on ask_or_proceed`. It answers routine prompts for you, and tells you the first time it does. Correct it once and it goes back to watching. |

Permission prompts are scored and answered in Claude Code, Cursor and Codex. Each agent earns its own trust: turning a kind on for one never turns it on for another (`personify auto on <type> --agent cursor`).

Cursor asks its hook before **every** shell command, including ones it would run without asking you. Sandboxed commands, and ones that finish too fast for anyone to have clicked, are not learned from, but an allow-listed slow command can still look like your yes. Re-run `personify init` once so Cursor also reports failed commands.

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
| `personify status` | Progress toward ready for each thing you can turn on, then what's connected and what it learned |
| `personify inbox` | What's held for you, what it answered, and its guesses next to your answers; `inbox clear` |
| `personify rules` | Rules it learned; `rules confirm <id>` to confirm one |
| `personify redlines` | View and change red lines |
| `personify auto` | Which types are ready; `auto on <type>` / `auto off <type>` (`auto off` alone turns everything off) |
| `personify trust` | The dial per category: auto, ask or always me |
| `personify report` | What happened while you were away |
| `personify away on` / `off` | Deny and queue what needs you while you're away |
| `personify name <name>` | What it calls you in messages to the agent (default "the user") |
| `personify audit` | Count the signals in your history (read-only) |
| `personify replay` | Score your recent past prompts and turns with the local model; `--dry-run` writes nothing |
| `personify quiz` | Ten quick cases for a head start. Quiz answers count less than live ones, and never toward ready |
| `personify import-reviews --repo <owner/name>` | Learn from your pull request reviews (read-only, through your `gh` login; asks first) |
| `personify mcp` | A read-only MCP tool, `judge`, your agent can call to ask what you'd do (see below) |
| `personify eval` | Personify against an agent with a notes file, on your newest 30% of decisions (read-only, local) |
| `personify model` | Check the local model; `model set <name>` to change it |
| `personify pause --repo <path>` | Ignore one repo (or add a `.personify-off` file to it) |
| `personify disconnect` | Remove hooks and stop the daemon (keeps your data) |
| `personify forget` | Delete one rule, one repo's data (`--repo <name>`), or everything (`--all`) |

## Let your agent ask first

`personify mcp` is a local MCP server with one tool, `judge`. The agent passes one of a command, a summary of a change with its paths, a question with options, or its "done" claim, and gets back `act`, `ask` or `hold` with a confidence, a reason and what that rests on. `act` only for kinds you turned on; red lines, credentials and destructive actions are always `hold`. It reads, and never records or learns.

```
claude mcp add personify -- personify mcp
```

Cursor (`mcp.json`):

```json
{ "mcpServers": { "personify": { "command": "personify", "args": ["mcp", "--agent", "cursor"] } } }
```

Codex (`config.toml`):

```toml
[mcp_servers.personify]
command = "personify"
args = ["mcp", "--agent", "codex"]
```

## Uninstall

```bash
personify disconnect        # remove hooks, stop the daemon, remove start-at-login
personify forget --all      # delete everything in ~/.personify
claude mcp remove personify # only if you added the MCP tool
npm rm -g personify-ai
ollama rm qwen3.5:4b        # optional
```

## Known limits

- **The model alone is weak.** On its own, the local model gives most prompts a similar low score. Most of the judgment today comes from your own approval history for each kind of action, so new kinds of actions get asked about until it has seen enough of them.
- **The new decisions have little data yet.** Most histories hold only a handful of rejected results or answered questions, so the done check, answering and catching work will only watch for a while.
- **Slow checks step aside.** The done and rejected-work checks have a 3 second limit. When one is late, the agent carries on as if Personify weren't there.
- **Rules come from your corrections and refusals.** If you rarely say no, it learns few rules. That's expected.
- **One tester so far.** The alpha exists to change that.

## License

Apache-2.0
