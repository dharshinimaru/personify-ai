# Personify v3: pre-registration

Committed before any v3 result exists. Nothing below is changed after results are seen; if something has
to change, it goes in a dated addendum at the bottom and the report says so.

## 1. Per-kind eval (`personify dev eval`)

**Data.** Every decision record in the taxonomy (13 kinds), from the user's history (read from past
transcripts, included repos only) plus any quiz, PR-review, review and live records. Target, the same
for every kind: did the user push back on the agent's choice (interrupt, correction, redirect), or let
it stand? Turns the user only answered are not scored.

**Split.** All records sorted by time. Oldest 70% train, newest 30% test. The model, calibrators,
per-kind thresholds and (if used) the local-model weight are built from the train part only. Calibrators
and thresholds learn from training cases each predicted from the training cases before it.

**Per kind, reported:** train and test n, Brier and ECE of P(push back), top-1, share answered (confidence
at or above the kind's threshold) and accuracy there, the user's self-consistency ceiling (adjacent pairs
of same-situation cases that agree; only when 20+ pairs), and three baselines: random (0.5), majority
(train share), last answer (newest train case of the kind).

**Verdict per kind.** Needs 30+ test cases and 2+ repo clusters, else "not enough data", no claim.
Paired Brier difference, Personify minus the better of random and majority; 95% interval from resampling
repos (4000 reps, seed 7). Better if the interval's upper end is below 0; worse if its lower end is above
0; otherwise tie.

**Local model.** Stacked only if it adds signal: its weight is fit on the newest 30% of training cases
(grid 0 to 0.5), kept only if it lowers their Brier by 0.002 or more, else 0. Run on at most 60 cases per
kind. Test cases never choose the weight.

## 2. Does Personify help? (`personify experiment`)

**Design.** Sessions alternate between **on** (consults, steers, asks, pre-reviews) and **off** (everything
is computed and logged, nothing is sent to the agent). Alternation is by session (or by repo if the
user picks that). Never more than 50% of sessions off.

**Primary metric.** Share of agent turns that changed files and were accepted without changes
(the user's next action did not edit, revert or reject them), per arm.

**Rule.** Personify helps if, with at least 20 sessions and 30 labelled turns in each arm, the on-minus-off
difference in that share is at least +5 points and its 95% interval (resampling sessions, 4000 reps,
seed 7) has a lower end above 0. It hurts if the interval's upper end is below 0. Anything else is "no
detectable effect". Below the sample sizes: "not enough sessions yet (k of N)".

**Secondary, described only, no verdict:** minutes from hand-off to the user's next action on that work,
asks per session (interruptions), drift caught, pre-review loops, rework rate (1 minus the primary).

## 3. Offline estimate: would pre-review have flagged past reworked turns?

**Data.** Past agent turns that changed files, labelled accept vs edit/reject from the user's next
action (existing work labels). Time split, oldest 70% train, newest 30% test.

**Predictor.** The v3 pre-review: features from the turn (size, folders, files written whole, test files
touched, docs touched, new dependency, ...) and the user's record per folder pattern, calibrated.
Flag a turn when P(accept) is below the cut. The cut is the highest one on the **training** part whose
precision for "reworked" is at least 1.5x the training rework rate with at least 10 flagged turns; if none,
it flags nothing.

**Reported on test:** precision, recall, flag rate, against flag-nothing (precision undefined, recall 0),
flag-everything (precision = base rate) and random flagging at the same rate. Labelled an estimate: the
labels are what happened without pre-review.

**Verdict.** Useful if test precision is at least 1.3x the test rework rate AND recall is at least 20%
AND at least 30 test turns were flagged-or-reworked in total; "not enough data" below 30 test turns;
otherwise "not useful yet".

## Addenda
**2026-12-07, after the first per-kind table had been seen.**
- A counting bug was fixed: past turns that changed files were in the data twice (once as a work turn,
  once as a decision record). The split went from 644/276 to 619/266 cases. No rule, threshold or verdict
  definition changed, and no kind's verdict changed.
- Section 3's predictor as built is a regularised logistic regression on the listed turn features plus
  scope, rename, end-to-end run, uncommitted, TODO and size. It has no separate per-folder record and no
  extra calibration step (folders enter only as "a folder this repo hasn't used"). The cut and verdict
  rules are as written. No result had been produced by it that this could favour: the data was too small
  for a verdict.
- The live pre-review blocks at P(sent back) of 0.5 or more (P(accept) below 0.5), only once `done` has
  earned trust. That live threshold is not the offline estimate's cut.

**2026-12-08, after the table had been seen and the labels audited ([LABELS-AUDIT.md](LABELS-AUDIT.md)).**
- Section 1's split changed: quiz answers still train but are no longer test cases. The target is a push-back
  on an agent's choice, and a quiz answer is not one. They were half of the `done` test set.
- The history labels changed: review notes that ask for changes now count as push-back, including pasted ones,
  and a "don't ..." later in an instruction no longer does. The patterns were written from the audited turns,
  so numbers on this history are not an out-of-sample test of them.
- No threshold or verdict definition changed.

**2026-12-08, second addendum: what counts as a turn that changed files (sections 2 and 3).**
- Git now counts as well as edit tools, so shell changes are included (how, and what it misses:
  [LABELS-AUDIT.md](LABELS-AUDIT.md)). The offline estimate went from 24/11 to 51/22 turns; its verdict is still
  "not enough data". No threshold or verdict definition changed.
