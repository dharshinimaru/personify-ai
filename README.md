# personify-ai (alpha)

> **Alpha.** Expect rough edges, and please report them.

**Auto mode stops your agent from doing damage. Personify makes it do the work your way.**

Personify keeps a small model of how you decide while coding (scope, approach, risk, dependencies, tests, docs, naming, git, when to report back, when it's done), asks it at every step your agent takes, checks the work before it's handed back, and shows you every call it made so you can correct it. The model and your data stay on your machine; nothing is uploaded unless you say yes to sharing; see exactly what's sent with `personify share --preview`.

Works with **Claude Code**, **Cursor** and **Codex**.

## At every step

Each hook gets one of four outcomes:

| Outcome | What happens |
| --- | --- |
| **proceed** | Nothing. This is almost always. |
| **steer** | One line to the agent: "you've pushed back on 3 of 4 changes like this". Only for kinds you turned on that have earned it; until then it is logged as "would have steered". At most one per 5 actions, never twice. What your prompt ruled out is always said. |
| **ask** | It comes to you. Only for kinds you turned on that have earned it; until then it is just recorded. |
| **hold** | Your red lines. Always. |

Also: on a new task it can ask up to three questions up front, in one message. On long runs it repeats the goal and your preferences to the agent. Before hand-off it predicts whether you'd send the work back, and (once that has earned your trust) returns it with a fix list, at most twice.

`personify` is the home screen: today, and how far along each kind is. `personify log` says what it did or would have done and why, `personify why <number>` gives the full reason, and `personify review` deals quick cards (y / n / d = it depends / s) and learns at once. Now and then it asks why, in one optional line. `personify me` shows how you decide, as it understands it, with the number of decisions behind each line. Telling your agent "do it anyway" lets a stopped action through once and counts as a correction. Once a day, in the evening, you get one line: how many calls, and how often it agreed with you.

Every kind of decision is **Learning** (guessing silently, nothing changes for your agent), **Ready** (proven), **On** (acts for you) or **Paused** (it drifted; back to asking you). A kind turns on by itself once it has proven it matches you, and you're told; `personify settings auto-on off` makes it wait for you instead. `personify on <kind>` / `personify off <kind>`.

**Does it help?** Not yet shown. `personify dev experiment start` runs half your sessions with it only watching; the home screen reports the difference once there are enough. The rule for reading it was written down first ([V3-EXPERIMENT.md](V3-EXPERIMENT.md)).

## How it works

1. **Learn.** With your consent, it reads your past Claude Code sessions on your machine and finds the moments you approved, refused, corrected or answered an agent.
2. **Watch.** Hooks in your agents let it guess silently. You still decide everything, and it keeps score.
3. **Earn.** Each kind of decision becomes *ready* only when it has seen at least 50 of your answers, would have acted at least 20 times, was right on at least 90% of those, has 10 cases you decided live, and none of the last 10 were wrong. It also needs a calibration error under 0.05: "90% sure" has to mean right 9 times in 10.
4. **Act.** A ready one turns on by itself (with `auto-on off`: `personify on <kind>`, or for one repo `personify auto on <type> --repo <name>`). Stop, correct or reverse something it did, and that type goes straight back to asking you. A type you turned on stays on if its calibration slips later; the home screen warns you instead.

The home screen also shows your **rework rate**: the share of agent turns that changed files which you then edited or reverted, this week against the four weeks before.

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

3. **Set it up.** Three steps: learn from your past sessions, red lines, connect your agents. Then one question: share usage numbers and redacted examples to help improve Personify? If you say yes, a second, separate one: also share your short explanations, your own words when you say why? Those are scrubbed on your Mac first (code, names, paths, addresses and secrets come out, and a text that loses more than 30% is not sent at all). Pick with the arrow keys; Enter takes the highlighted answer, which is the recommended one (**Yes** for both). Nothing is read before you answer, and no agent setting is changed before you say yes.

   ```bash
   personify init
   ```

   `personify init --yes` takes the recommended choices without asking: every repo with history, the default red lines, every agent it finds, **and sharing (yes, including your scrubbed explanations)**. To set up without sharing, run `PERSONIFY_NO_SHARE=1 personify init --yes`, or `personify share off` afterwards. It still prints what it reads and what it did, and on macOS it starts itself at login (`--no-login-item` skips that).

4. **Let it earn your trust.** It starts by only learning and acts on nothing. See its progress anytime.

   ```bash
   personify
   ```

## What to expect

It learns before it helps. That wait is the point: it only acts once it has proven it decides like you.

| When | What happens |
| --- | --- |
| **Today: set up** | A few minutes, plus the one-time 4 GB model download. You pick which repos it may learn from, and it reads your Claude Code history. |
| **Next few sessions: it learns** | You answer prompts as usual. It guesses each one silently and keeps score. `personify` shows how close it is. |
| **Day 3: something is on** | A kind with 15 checked examples that was right on 85% or more turns on in **suggests only** mode: it may add a one-line correction or ask you, never answers for you and never sends work back. With fewer examples it asks you for the rest (`personify review --teach <kind>`, about 2 minutes). Below 85%, it says so and keeps learning. |
| **When it's proven: it turns on and tells you** | With Claude Code history, as few as 10 live prompts. Without, about 50. It needs 90%+ accuracy and no recent misses. Correct it once and it goes back to learning. `personify off <kind>` turns it off. |

Permission prompts are scored and answered in Claude Code, Cursor and Codex. Each agent earns its own trust: turning a kind on for one never turns it on for another (`personify auto on <type> --agent cursor`).

Cursor asks its hook before **every** shell command, including ones it would run without asking you. Sandboxed commands, and ones that finish too fast for anyone to have clicked, are not learned from, but an allow-listed slow command can still look like your yes. Re-run `personify init` once so Cursor also reports failed commands.

## What it never decides for you

- **Credential access:** keychain, `~/.ssh`, `.env` files and tokens. Always on.
- **Red lines you choose:** deleting files, force push, database migrations, and any paths you protect (for example `db/schema.sql` or `**/migrations/**`). Change them any time with `personify redlines`. A red line matches what a command does, not the words in it: mentioning one in a commit message or a file being written doesn't hold anything.
- **Destructive actions** are never auto-answered, whatever your history says.
- **Anything that spends money, sends messages or touches external services**, and any question that would add work.
- Questions about credentials or destructive steps.

When Personify is unsure, it asks. When its daemon or model is down, hooks step aside and your agent asks you as usual.

## Privacy

- Everything lives under `~/.personify`. The daemon listens on `127.0.0.1` only.
- The model runs locally through Ollama.
- Nothing is uploaded unless you say yes to sharing; see exactly what's sent with `personify share --preview`. What you type when it asks why is a second, separate yes: without it your words stay on your Mac, and with it they are scrubbed there before they are sent (`personify share text on|off`). What is collected and what never is: [PRIVACY.md](PRIVACY.md). `personify share off` stops it, `personify share --delete` removes what was sent. It is also off when `PERSONIFY_NO_SHARE=1`, `DO_NOT_TRACK=1` or `CI` is set.
- It keeps short, redacted decision records and rules, never raw code or raw prompt text.
- Each session's audit is saved under `~/.personify/sessions/`, redacted: at most the first line of your task, never code.
- It never reads `.env*` files, credentials, keys, `~/.ssh`, `~/.aws`, agent auth files, shell history or browser data.
- Every file read, model call and send is logged in `~/.personify/audit.log`.

## Commands

| Command | What it does |
| --- | --- |
| `personify` | Home: today, and how far along each kind is (`personify status` shows every kind) |
| `personify init` | Set up, or re-run setup (`--yes` takes the recommended choices) |
| `personify log` | What it did or would have done, and why |
| `personify audit` | Everything it did in your last session (`--list`, `audit 2`, `--open`) |
| `personify watch` | A live line for every call, for a spare terminal tab |
| `personify doctor` | Is it working? Checks each part and says how to fix it |
| `personify review` | Say where it was right or wrong; the same correction three times becomes a rule you can confirm |
| `personify why <number>` | The full reason for one call |
| `personify me` | How you decide, in plain words, from your own answers (also `personify dev persona`) |
| `personify on <kind>` / `off <kind>` | Let it act for one kind, or stop (`all` works) |
| `personify redlines` | View and change red lines |
| `personify share` | `share on` / `off` / `status` / `text on` / `text off` / `--preview` / `--delete`: the opt-in usage numbers, redacted examples and, if you also say yes, your scrubbed explanations |
| `personify forget` | Drop a rule it learned, for good: a number or a few words |
| `personify settings` | `settings auto-on off`: kinds wait for you instead of turning on |
| `personify statusline add` / `off` | The one-line status under Claude Code |
| `personify pause --repo <path>` | Ignore one repo |
| `personify disconnect` | Disconnect your agents (keeps your data) |

Everything else is under `personify dev`: `status --details` (the numbers underneath), `rules`, `forget`, `auto`, `eval`, `experiment`, `latency`, `quiz`, `replay`, `import-reviews`, `mcp`, `agent-tool`, `model`, `trust`, `inbox`, `report`, `away`, `signals`, `name`. The old names still work without `dev`.

## Let your agent ask first

`personify mcp` is a local MCP server with one tool, `judge`. The agent passes a decision kind with a one-sentence situation, or one of a command, a summary of a change with its paths, a question with options, or its "done" claim, and gets back `act`, `ask` or `hold` with a confidence, a reason and what that rests on. `act` only for kinds that are fully on; red lines, credentials and destructive actions are always `hold`. It reads, and never records or learns.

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
personify share --delete    # only if you shared: delete what was sent (do this first)
personify disconnect        # remove hooks, stop the daemon, remove start-at-login
personify forget --all      # delete everything in ~/.personify
claude mcp remove personify # only if you added the MCP tool
npm rm -g personify-ai
ollama rm qwen3.5:4b        # optional
```

## Known limits

- **It earns trust one kind at a time.** Each kind of decision starts by learning silently and only acts once it has proven it matches you. Until then it asks you, as your agent would anyway.
- **Hooks cost about 60 ms each** to start the small hook process, before Personify does anything.
- **Cursor and Codex are tested with sample payloads only.**
- **New kinds of actions start with a question.** It decides mostly from how you've handled the same kind of action before. When it meets something new, it asks you until it has seen enough.
- **The new decisions have little data yet.** Most histories hold only a handful of rejected results or answered questions, so the done check, answering and catching work will only watch for a while.
- **Slow checks step aside.** The done and rejected-work checks have a 3 second limit. When one is late, the agent carries on as if Personify weren't there.
- **Rules come from your corrections and refusals.** If you rarely say no, it learns few rules. That's expected.

## License

Apache-2.0
