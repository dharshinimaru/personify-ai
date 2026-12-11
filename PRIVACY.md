# Privacy

Personify works on your Mac. **Nothing is uploaded unless you say yes to sharing; see exactly what's sent with `personify share --preview`.**

## The question

At the end of `personify init` you are asked once whether to share. The highlight starts on **Yes**, so pressing Enter means yes. `personify init --yes` also means yes. If you set Personify up before sharing existed, you are asked once, after the next `personify` command you type in a terminal. Until you answer, nothing is sent.

You are not asked, and nothing is sent, when `PERSONIFY_NO_SHARE=1` or `DO_NOT_TRACK=1` or `CI` is set, or when setup runs without a terminal and without `--yes`. The background service only sees the settings it was started with, so if you add one of these later, also run `personify share off`.

## Why

So the people building Personify can tell whether it works for anyone besides its author, and make it decide better by seeing more than one person's decisions.

## What is sent

Once a day, over HTTPS. Only what happened after you said yes, going back at most 7 days (so a late answer can update a day already sent).

**About the install**

- A random id, made when you say yes. It is not derived from your name, your computer or anything on it, and it is not tied to you.
- Personify's version, the operating system and its major version (on a Mac, the Darwin version), Node's major version.
- Which agents are connected (Claude Code, Cursor, Codex).
- The local model's name if it is a public one (such as `qwen3.5:4b`), otherwise "other".
- Days since setup, and which version of this page you agreed to.

**Numbers for each day**

- Sessions and steps checked.
- How often it held, steered, asked, answered, sent work back or let a step through, and how often it would have while still learning.
- For each kind of decision: its state (Learning, Ready, Suggests, On, Paused), how many guesses were checked, how many were right, how many it would have acted on, and how sure it was, counted in five bands.
- How many of your agent's turns that changed files you then reworked.
- If you run the on-and-off experiment: for each half, sessions, turns, and turns you accepted without changes.
- How long Personify took to decide, by agent and kind of step.
- Error counts, by a fixed code. Never an error message.
- How many review cards you answered.

**One short example per decision**

- The kind of decision, the agent, and the tool (such as Bash or Edit; any third-party tool is just "mcp" or "other").
- For a command, its shape: the program and its own words, with everything of yours replaced. `git push --force origin my-branch` becomes `git push --force <ref> <ref>`. Words come only from a fixed list in the source ([src/share/schema.ts](https://github.com/dharshinimaru/personify-ai/blob/main/src/share/schema.ts)).
- Rough sizes and yes/no facts: files changed (0, 1, 2-3, 4-9, 10+), lines, whether a dependency was added, whether the work was run after the last edit, and the like.
- What Personify guessed, how sure it was, and what you did (approved, rejected, kept, changed, reverted, or your review answer).
- The date.
- The repository as a scrambled code. The key that scrambles it never leaves your Mac, so two examples from one repository can be grouped but the repository cannot be named.

## What is never sent

Code. Diffs. Your prompts or anything you or the agent wrote. File or folder names. Repository names. Paths. URLs. Usernames. Email addresses. Host names. IP addresses. Environment variables. Your rules. Your red-line paths.

This is enforced in one place: there is no free-text field. Anything that isn't a number, a yes/no, a value from a fixed list, or a strictly shaped id or version is refused before it leaves, and the server refuses it again. Tests feed it secrets, paths and prompts and check that none come out.

Your IP address is visible to any server you connect to. The collection endpoint does not store it, but the hosting company (Vercel) keeps ordinary request logs.

## See it, stop it, delete it

| | |
| --- | --- |
| `personify share --preview` | The exact data the next send would contain. While sharing is off, an example from your last day (never sent). |
| `personify share status` | On or off, when it last sent, when it will next, and your install id. |
| `personify share off` | Stops sending and throws away anything waiting. |
| `personify share on` | Starts again, from that moment. |
| `personify share --delete` | Turns sharing off and deletes everything held under your install id. |

Run `personify share --delete` **before** `personify forget --all`: wiping your data also wipes the id needed to ask for deletion.

After a delete, the server keeps only the deleted id, so that a send already on its way can't bring the data back.

Waiting data sits in `~/.personify/share-queue/`, and every send and failure is noted in `~/.personify/audit.log`. If a send keeps failing for 7 days it is dropped.

## The install id

It lets one install's days be added up and deleted. It isn't tied to you: there's no account, no name and no email, and nothing on your computer was used to make it.
