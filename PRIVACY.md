# Privacy

Personify works on your Mac. **Nothing is uploaded unless you say yes to sharing; see exactly what's sent with `personify share --preview`.** Your own words are a second, separate question.

## The question

At the end of `personify init` you are asked once whether to share. The highlight starts on **Yes**, so pressing Enter means yes. `personify init --yes` also means yes. If you set Personify up before sharing existed, you are asked once, after the next `personify` command you type in a terminal. Until you answer, nothing is sent.

You are not asked, and nothing is sent, when `PERSONIFY_NO_SHARE=1` or `DO_NOT_TRACK=1` or `CI` is set, or when setup runs without a terminal and without `--yes`. The background service only sees the settings it was started with, so if you add one of these later, also run `personify share off`.

## The second question: your own words

When Personify asks why you did something, you may type a few words. Those words stay on your Mac unless you also say yes to this, asked right after the first question:

```
Also share your short explanations?
Your own words when you say why (scrubbed of code, names, paths and secrets on this Mac first).

❯ Yes, share them
  No, keep them on this Mac
```

Enter means yes. `personify init --yes` also means yes. It is only asked if you said yes to the first question. If you said yes to sharing before this question existed, you are asked it once, at the next `personify` command you type in a terminal; until you answer, no text is sent. Only words you typed after saying yes are ever sent. `personify share text off` stops it and `personify share text on` starts it again.

**How your words are scrubbed**, on your Mac, before anything is queued:

- Removed: code (anything in backticks or that looks like code or a command flag), file names and paths, web addresses, email addresses, @handles, IP addresses, anything the secret detectors recognise, and numbers longer than 4 digits.
- A word starting with a capital that isn't on a short list of ordinary words becomes `<name>`. So do your repository names and your user name, however you write them.
- At most 200 characters are kept.
- If more than 30% of what you wrote had to be removed, none of it is sent.

No scrubber catches everything. A person's or company's name written all in lower case, or a name that is also an ordinary word, can get through. `personify share --preview` shows each text exactly as it would be sent; if you'd rather not check, say no.

## Why

So the people building Personify can tell whether it works, and make it decide better by learning from more decisions.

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

**About the situation and the choice**, in the same example, each a value from a fixed list, a yes/no or a size band:

- The type of task (fix, feature, refactor, test, docs, research, other), worked out on your Mac from the prompt. The prompt is not sent.
- The language and framework of the repository, whether it has tests, and whether it looks like a prototype or production code.
- Where in the work it happened: how many steps in, minutes since your prompt, files changed so far, whether tests had been run, the size of the change waiting for you, whether you seemed to be away, and whether the prompt mentioned a deadline.
- The kind of choice (permission, scope, done, approach), which option the agent was about to take and which you ended up with. An approach the agent described in its own words is sent only as "its own" or "another".
- How firmly you chose: at once or after a pause, whether you said "never", "always" or "for now", and how often you had made the same correction.
- If you answered "it depends": which of these it depends on, among tests, prototype or production, change size, deadline, and whether you were there.
- Whether you overrode Personify.
- A day later, if the step changed files: whether the change was kept, edited, reverted or deleted, by whom (you or the agent), roughly how many lines, how many are still there, and roughly how many commits. Counts only, never the lines.

**Your explanations**, only with the second yes: the scrubbed reason you gave, and the scrubbed "it depends on" text when it didn't match anything in the list above.

## What is never sent

Code. Diffs. Your prompts or anything you or the agent wrote. File or folder names. Repository names. Paths. URLs. Usernames. Email addresses. Host names. IP addresses. Environment variables. Your rules. Your red-line paths.

This is enforced in one place. Anything that isn't a number, a yes/no, a value from a fixed list, or a strictly shaped id or version is refused before it leaves, and the server refuses it again. The one exception is your explanations: they are accepted only in a send that says you agreed to them, only after scrubbing, and the server keeps them apart from everything else. Tests feed it secrets, paths and prompts and check that none come out.

Your IP address is visible to any server you connect to. The collection endpoint does not store it, but the hosting company (Vercel) keeps ordinary request logs.

## See it, stop it, delete it

| | |
| --- | --- |
| `personify share --preview` | The exact data the next send would contain. While sharing is off, an example from your last day (never sent). |
| `personify share status` | On or off, when it last sent, when it will next, and your install id. |
| `personify share off` | Stops sending and throws away anything waiting. |
| `personify share on` | Starts again, from that moment. |
| `personify share text on` / `off` | Shares, or keeps here, your own explanations. `off` also strips them from anything waiting. Words already sent are removed by `--delete`. |
| `personify share --delete` | Turns sharing off and deletes everything held under your install id. |

Run `personify share --delete` **before** `personify forget --all`: wiping your data also wipes the id needed to ask for deletion.

After a delete, the server keeps only the deleted id, so that a send already on its way can't bring the data back.

Waiting data sits in `~/.personify/share-queue/`, and every send and failure is noted in `~/.personify/audit.log`. If a send keeps failing for 7 days it is dropped.

## The install id

It lets one install's days be added up and deleted. It isn't tied to you: there's no account, no name and no email, and nothing on your computer was used to make it.
