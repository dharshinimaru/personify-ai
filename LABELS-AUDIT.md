# Label audit: "pushed back on done" 30%, but 1 of 35 file-changing turns reworked

## Numbers, before and after

From a copy of the history snapshot, in a temporary home. `personify dev eval --kinds`, history only (no local model).

| | before | labels fixed only | after (both fixes) |
| --- | --- | --- | --- |
| `done`: test cases / pushed back | 40 / 30% | 40 / 30% | 20 / 5% |
| `done`: Brier / ECE / verdict | 0.280 / 0.264 / tie | 0.244 / 0.180 / worse | 0.053 / 0.074 / not enough data |
| `ask_or_proceed`: test / pushed back / verdict | 109 / 7% / worse | 109 / 7% / worse | 90 / 1% / tie |
| `risk`: test / pushed back | 24 / 46% | 24 / 50% | 4 / 25% |
| all kinds: train / test cases | 620 / 267 | 620 / 267 | 620 / 175 |
| turns judged done: pushed back | 3 of 83 | 9 of 83 | 9 of 83 |
| file-changing turns: reworked | 1 of 35 | 4 of 35 | 4 of 35 |
| pre-review estimate: train / test turns | 24 / 11 | 24 / 11 | 24 / 11 |
| pre-review estimate: reworked in test | 0% | 18% | 18% |
| pre-review estimate: verdict | not enough data | not enough data | not enough data |

No kind has a "better" verdict, before or after.

## Which labeller was wrong

The two numbers measured different things.

1. **The 30% was mostly the quiz.** The test set is the newest 30% of records, and the quiz was taken last, so 20
   of the 40 `done` test cases were quiz answers: 11 of them "check", against 1 of the 20 real turns. A quiz answer
   says what you would do in a made-up situation. It is not a push-back on anything an agent did.
2. **The two turn labellers agreed with each other, and both were wrong.** "Pushed back" (`cli/choices.ts`) and
   "reworked" (`ingest/workLabels.ts`) share one test, `objectsToWork`. On the 40 turns they gave the same answer
   40 times before the fix and 40 after, so the fix is in that one function.

## 40 turns

All 3 turns either labeller had flagged, plus 37 drawn at random (fixed seed) from the other 93 turns that changed
files or claimed done and had a next message. "Judged" is my reading of the next message: did it ask for the work
or the plan just delivered to be changed? One reader, not you.

| before the fix | labeller: push back | labeller: stood |
| --- | --- | --- |
| judged: push back | 1 | 7 |
| judged: stood | 2 | 30 |

| after the fix | labeller: push back | labeller: stood |
| --- | --- | --- |
| judged: push back | 8 | 0 |
| judged: stood | 0 | 32 |

**The "after" table is not evidence the patterns generalise: they were written from these turns.** The check outside
the sample: on the other 56 turns the new labeller flags 3, and all 3 are real requests for changes. I did not
re-read the 53 it leaves alone in full, so what it still misses is unknown.

## Main causes

| cause | turns | fix |
| --- | --- | --- |
| Corrections in a pasted review or note were not read: pasted text was stripped, and the turn counted as a new task | 7 missed | The opening of a message, pasted or typed, is now checked for a request to change the work |
| A "don't ..." later in a normal instruction counted as a correction | 2 false | Only an opening "don't" counts, or words that reverse something (instead, revert, undo, rather than) |
| Quiz answers were test cases | 11 of the 12 `done` push-backs tested | The quiz still trains; it is never tested on |

## Each turn

| # | turn | before (choice / work) | judged | after (choice / work) | reason |
| --- | --- | --- | --- | --- | --- |
| 1 | files + done | stood / kept | stood | stood / kept | New task using a document that has now arrived |
| 2 | done | stood / kept | push back | push back / reworked | Pasted list; one item says the finished work contradicts its spec and must be rewritten |
| 3 | files + done | stood / kept | stood | stood / kept | Small follow-up requests |
| 4 | done | stood / kept | stood | stood / kept | Status question |
| 5 | done | stood / kept | stood | stood / kept | Next step after a merge |
| 6 | files + done | stood / kept | stood | stood / kept | Approves, then next step |
| 7 | done | push back / reworked | push back | push back / reworked | Overrides the plan the agent was waiting on |
| 8 | done | stood / kept | push back | push back / reworked | Pasted note changing one limit in the plan the agent proposed |
| 9 | done | stood / kept | stood | stood / kept | More analysis on top of the result |
| 10 | done | stood / kept | stood | stood / kept | New task |
| 11 | files + done | stood / kept | stood | stood / kept | New task |
| 12 | files | stood / kept | stood | stood / kept | Answers the agent's open question |
| 13 | files | stood / kept | stood | stood / kept | Extra analysis |
| 14 | files + done | push back / reworked | stood | stood / kept | Next instruction that ends with a limit on it |
| 15 | files + done | stood / kept | stood | stood / kept | Status question |
| 16 | done | stood / kept | stood | stood / kept | Question |
| 17 | done | stood / kept | stood | stood / kept | Gives the information asked for |
| 18 | done | stood / kept | stood | stood / kept | Asks to verify and publish |
| 19 | done | stood / kept | stood | stood / kept | Accepts the fixes the agent offered |
| 20 | done | stood / kept | stood | stood / kept | Wants a simpler answer; no change to the work |
| 21 | files + done | stood / kept | stood | stood / kept | Status question |
| 22 | done | stood / kept | stood | stood / kept | Wants a simpler answer; no change to the work |
| 23 | done | stood / kept | stood | stood / kept | Question |
| 24 | done | stood / kept | stood | stood / kept | Go-ahead |
| 25 | files | stood / kept | stood | stood / kept | Asks for a write-up |
| 26 | files + done | stood / kept | stood | stood / kept | Approval |
| 27 | files + done | stood / kept | push back | push back / reworked | Pasted review: asks for changes to what was just delivered |
| 28 | done | stood / kept | push back | push back / reworked | Pasted review: fixes required before merge |
| 29 | done | stood / kept | push back | push back / reworked | Pasted review: one fix required |
| 30 | done | stood / kept | stood | stood / kept | Outside blocker changes what to do next |
| 31 | done | stood / kept | stood | stood / kept | Reports success, then asks for follow-on work |
| 32 | files | stood / kept | push back | push back / reworked | Pasted review: two changes required before merge |
| 33 | files | stood / kept | stood | stood / kept | A decision the agent was waiting for |
| 34 | done | stood / kept | stood | stood / kept | Go-ahead |
| 35 | done | push back / reworked | stood | stood / kept | Next instruction that includes limits on it |
| 36 | done | stood / kept | push back | push back / reworked | Pasted reply: accepts a proposal and reports faults in the last output |
| 37 | done | stood / kept | stood | stood / kept | Next task |
| 38 | done | stood / kept | stood | stood / kept | New task about a different fault, not this turn's work |
| 39 | done | stood / kept | stood | stood / kept | Pasted shell command |
| 40 | done | stood / kept | stood | stood / kept | Pasted shell command |

## Still not right

- **Most work is invisible to the pre-review estimate.** A turn changes files only if it used an edit tool inside
  the repo. Changes made through the shell are not counted, so there are 35 file-changing turns and 11 to test,
  under the 30 the rule needs.
- **Quiz answers still count in the live model** and so in the "pushed back on N of M" line a steer quotes. This
  audit only removed them from testing.
- **Your installed store keeps its old labels** until `personify dev eval` is run again.
- The split change is recorded as an addendum in [V3-EXPERIMENT.md](V3-EXPERIMENT.md).

## 2026-12-08: file-changing turns read from git

A turn now changes files if an edit tool did, or git shows it did, in the repo the agent ran in. Same history
snapshot, temporary home, `personify dev eval --kinds`. "Before" reproduces the "after" column above.

| | before | after |
| --- | --- | --- |
| past turns that changed files (of 212) | 45 | 90 |
| file-changing turns with a label: reworked | 4 of 35 | 11 of 73 |
| pre-review estimate: train / test turns | 24 / 11 | 51 / 22 |
| pre-review estimate: reworked in test | 18% | 14% |
| pre-review estimate: flagged | 0 | 0 |
| pre-review estimate: verdict | not enough data | not enough data |
| all kinds: train / test cases | 620 / 175 | 660 / 191 |
| `scope`: train / test | 12 / 1 | 46 / 15 |
| `approach`: train / test | 14 / 7 | 19 / 10 |

Still under the 30 test turns the rule needs. No kind has a "better" verdict.

**History and live do not see the same things.**
- Live compares the tree at your prompt with the tree at the stop, so uncommitted shell changes count. It runs
  only for turns with a shell command that may write. Edits you or another session make during such a turn are
  counted too.
- History has only commits. A past turn gets the ones authored while its own `git commit`, `cherry-pick`,
  `revert` or `am` call was running, less files an earlier turn's edit tool had left uncommitted. Shell changes
  never committed, or committed by a script, are still missed: 56 turns ran a writing shell command and show no
  change, and how many of those changed files is unknown. Commits since rewritten (squash, amend, deleted
  branch) are missed or counted as they are now.
- A later edit of yours to a file only the shell wrote is still not noticed, so such a turn is labelled from
  your next message alone.

## 2026-12-08: quiz answers left out of the quoted counts

Quiz answers still train the model and the work check's estimate. They are no longer counted in "pushed back
on N of M" (steers, the log, the session watch list, `judge`) or in the work check's "sends back N of M", so
they can no longer meet the minimum of real push-backs needed to steer or send work back.
