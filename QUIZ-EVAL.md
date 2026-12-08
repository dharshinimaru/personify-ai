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

## Addendum: predicting your picks from your own history (written before the first run of this code)

Same data, same fixed 30% answer hold-out. Fixed in `src/cli/quizPredict.ts` before any held-out answer
was scored; none of it is tuned on a test split.

- **Question templates.** Each template has one fixed option order, plus a last option "Depends (say on
  what)" stored as a condition. A template's key is its kind plus its options, so older answers (shown
  shuffled) still group with the right template.
- **Ceiling.** Self-consistency: over templates answered more than once, the share of answer pairs that
  picked the same option. Answers given in `--review` mode (last pick on screen) are flagged and left out
  of it, and out of both test splits.
- **Rows.** random; majority per category (smoothed counts of the option picked in the kind); same
  template -> my last answer (all probability on it; absent when there is none); my history; model alone;
  the stack.
- **History.** Same-template answers (else same category), weight 0.97 per newer answer, x2 for the same
  repo, add-one smoothing.
- **Stack.** Conditional logit over the options (L2 = 1), features: log template prior, log category
  prior, same-repo share, option is cautious, risky repo (trading/crypto) x cautious, log model
  probability. Features for each training answer come from the other training answers. Temperature
  calibration on 5-fold cross-fitted scores. Abstains when its top probability is below 0.6.
- **Splits.** *Repeated templates*: held-out answers whose template has a training answer; trained on
  the other 70%. *Unseen templates*: a second fixed 30%, of whole templates (`isTemplateHeldOut`); every
  answer to those is test, none trains, and no held-out answer trains.
- **Metric.** Multiclass Brier (sum over options of squared error; random on k options is 1 - 1/k) and
  top-1. Interval on the Brier difference: resampling repo x kind clusters, 4000 reps, seed 7.
- **Success.** (1) stack Brier below "same template -> my last answer" on repeated templates; (2) stack
  top-1 within 10 points of the ceiling. Top-1 is the forced pick; the abstaining accuracy is shown too.
