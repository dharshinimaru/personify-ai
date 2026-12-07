# Deep quiz: does Personify predict your picks better than a frontier model with notes?

## Pre-registration (committed before the eval code exists)

**Data.** The answers to `personify quiz --deep`: up to 100 choice-point questions (20 each of
ask-or-proceed, risk, approach, scope, done) made from your included repos, each with 2 to 4 options.
Answers are stored as `quiz` labels of kind `choice`. An answer that is only "depends: ..." has no
option to predict and is left out of scoring; an option plus a note counts as that option.

**Hold-out.** A fixed pseudo-random 30%: an answer is held out when `sha1("quiz-holdout-v1:" + question id)`,
read as a number in [0,1), is below 0.30. It depends only on the question, so resuming or answering in
a different order never moves an answer between the two sides. Held-out answers are used by nobody for
anything: not in either side's notes, past answers or calibrator. Nothing else reads `choice` labels
(permission, work and question learning all filter on their own kind), so they stay out of every other
test set.

**Predictors, same questions, same options:**
- *Personify stack*: the local model's weights over the options, blended with the user's own record
  (their earlier training answers to similar questions, by option wording and kind, full weight), then a
  pooled calibrator fit on the training answers (one pool across the five kinds).
- *Frontier + notes + calibration*: `claude-haiku-5-5`, one fixed prompt, no tuning. Notes are the
  usual notes file (rules, red lines, corrections, approvals) plus every training answer as a line.
  When scoring a training answer, that answer is left out of the notes (no peeking at its own label).
  The same pooled calibrator class, fit on Haiku's own training outputs.

**Target and metric.** Each side names the option it thinks you'd pick and a probability for it. The
event is "that option is the one you picked". Brier on that probability. Paired per-case difference
(Personify minus frontier-with-calibration), 95% interval from resampling clusters (repo x kind; 4000
reps, seed 7). Spend cap $2.

**Verdict (same machinery as the other kinds).**
- Needs **at least 30 held-out scored cases** and at least 2 clusters; otherwise **not enough data**
  and no claim either way. With 100 questions answered that is about 30 cases, so skipping or
  answering "depends" a lot can make it inconclusive.
- *Personify better* if the interval's upper end is below 0; *baseline better* if its lower end is above
  0; otherwise *tie*.
- To count as judgment, Personify's accuracy must also beat chance (mean of 1 / options per case).
- Per-kind rows (about 6 cases each) are shown for description only and carry no verdict.

**Run discipline.** One run. Prompts, weights and thresholds are not changed after the held-out
answers are scored. Cases a model failed on are left out and counted.

## Status and how to run it

**Not run yet: there are no deep-quiz answers on this machine.** The quiz is yours to answer; nothing
here answers it for you. With no scorable answers `personify eval` adds no quiz row.

1. `personify quiz --deep`: answer as many as you like (q stops, Enter skips, a skipped one comes back).
   Resume any time. Aim for all 100, as about 30 held-out answers are needed for a verdict.
2. `personify eval`: adds the row "deep-quiz picks (30% held out)" using the local model for both
   sides. This is the same code path, with a local baseline in place of Haiku.
3. The pre-registered comparison, against Haiku with the $2 cap (sends the notes and the redacted
   questions to the Claude API, so it asks for the flag):
   `node dist/bench/frontierBaseline.js --send-history --cap 2 --json quiz-eval.json`

Implementation notes (none of these change the rule above): the deep-quiz row is judged against the
"baseline + calibration" row, not the plain baseline; training answers carry full weight in Personify's
record of your earlier picks; held-out membership is `isHeldOut` in `src/cli/deepQuiz.ts`.
