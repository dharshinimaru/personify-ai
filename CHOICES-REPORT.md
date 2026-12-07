# Choice points: does Personify judge the agent's silent choices?

## Pre-registration (committed before the eval ran)

Written after seeing the label counts (how many choice points of each kind and outcome exist) and
before any model was run on the test window. The counts are why the data thresholds below are what
they are, and why an "inconclusive" result is the likely one. That is stated here so it isn't a
surprise later.

**Data.** Choice points from the included repos' history (`src/cli/choices.ts`). One per (agent turn,
kind the turn shows). Raw text stays in memory; summaries are redacted one-liners.

**Target.** `redirected` = the user's next message is an interrupt, a correction, or a redirect.
Answers to the agent's own question are not scored. *Secondary, exploratory:* `redirected_broad` also
counts "moved on with a new instruction" as pushback. Only the primary target decides pass or fail.

**Split.** Choice points sorted by time. The older 70% of distinct turns train; the newest 30% test.
Neither side learns anything from the test window.

**Predictors, both given the same cases and the same situation (kind, what the agent did, repo):**
- *Personify stack*: the local model's read (`qwen3.5:4b`), blended with the user's own history
  features (smoothed redirect rate per kind and repo, from the training window), then the pooled
  calibrator fit on the training window.
- *Frontier + notes + calibration*: `claude-haiku-5-5` through the existing frontier runner, given the
  notes file built from the training window (rules, red lines, corrections, permission record, no
  per-kind rates), one fixed prompt with no wording tuning, then the same pooled calibrator class fit
  on Haiku's own training-window outputs. Spend cap $3.

**Metric.** Brier on the target. Paired per-case difference (Personify minus frontier), 95% interval
from resampling whole sessions (4000 reps, seed 7). Kinds overlap (one turn can show several), so the
**overall** row uses one choice point per turn.

**Per-kind verdict.**
- A kind needs **at least 30 test cases and at least 5 redirects** in the test window. Below that the
  verdict is **inconclusive (not enough data)**: no claim either way.
- With enough data: *Personify better* if the interval's upper end is below 0; *frontier better* if its
  lower end is above 0; otherwise *tie*.
- A winner also has to beat always guessing the training-window rate, or it shows no judgment at all.

**Overall pass rule.** "The Personify stack beats frontier + notes + calibration on the agent's silent
choices" is:
- **PASS** only if the overall row has enough data (30 cases, 5 redirects) and Personify is better
  there, in at least two kinds with enough data Personify is better, and in no kind with enough data is
  the frontier better.
- **FAIL** if the frontier is better on the overall row or on any kind with enough data.
- **INCONCLUSIVE** in every other case, including when no row has enough data.

**Run discipline.** One run. If it crashes, the same configuration is rerun. Prompts, framings and
thresholds are not changed after the test window has been scored. Cases a model failed on are left out
and counted.

(Results are added below by the eval run.)
