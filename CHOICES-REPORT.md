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


---

## 1. Choice points in your history

57 sessions, 210 agent turns, 108 turns that made at least one choice, 185 choice points (a turn that
changed many files and also pushed counts as both `scope` and `risk`). Per kind and outcome:

| kind | points | accepted | new_instruction | answer | correction | redirect | interrupt |
|---|---|---|---|---|---|---|---|
| ask_or_proceed | 12 | 0 | 0 | 12 | 0 | 0 | 0 |
| risk | 50 | 23 | 20 | 5 | 1 | 0 | 1 |
| approach | 22 | 14 | 6 | 1 | 1 | 0 | 0 |
| scope | 16 | 8 | 4 | 4 | 0 | 0 | 0 |
| done | 85 | 52 | 25 | 5 | 3 | 0 | 0 |

By turn: 60 accepted, 32 moved on with a new instruction, 12 answered, 3 corrected, 1 interrupted,
0 redirected. **Only 4 turns in 4 sessions were pushed back on.**

- "Moved on with a new instruction" is kept as its own outcome instead of being dropped. The earlier
  figure of 68 was counted on permission-decision windows; this is counted on agent turns (32), so the
  two numbers are different units and I did not reconcile them one-to-one.
- `redirect` is empty: the existing correction detector already catches the phrasings my redirect
  pattern looks for ("instead", "use X not Y"), so those land in `correction`.
- The kind rules are heuristics on the agent's turn (see `src/cli/choices.ts`). `done` is permissive
  (any closing claim word) and `risk` fires on commands such as `git push`.

## 2. judge and SessionStart

- `judge` takes two more shapes, `risk` and `approach` (one sentence each, no code). It scores them
  with the local model, blended with your saved record of how often you pushed back on that kind of
  choice. It never says `act`: letting the agent proceed on a choice isn't something you can turn on yet.
  It says `hold` only when the red-line check trips, or when your own record shows 3+ pushbacks on that
  kind and the score is above your threshold; otherwise `ask`. Replies are uncalibrated for these
  kinds (no calibration map is saved yet).
- `personify eval` now also saves that record (counts per kind and repo).
- SessionStart adds two lines before the red lines: call `judge` before choosing an approach, widening
  scope, a risky action, or deciding whether to ask. The context budget rose from 15 to 20 lines, and
  when it is over budget the task and rules are trimmed, never the red lines or those two lines.

## 3. Eval result (one run, rule as pre-registered)

Time split at 2026-11-17T19:46Z: 79 turns train, 29 turns test (46 choice points, none failed).
Frontier model `claude-haiku-5-5`, spend $0.14 of the $3 cap. Brier, lower is better.

**Primary target (interrupt, correction or redirect). Overall verdict: INCONCLUSIVE.**

| choice | test n | redirects in test | Personify | frontier + notes + cal | always the old rate | verdict |
|---|---|---|---|---|---|---|
| ask or proceed | 0 | 0 | n/a | n/a | n/a | not enough data |
| risk | 11 | 0 | 0.003 | 0.000 | 0.003 | not enough data |
| approach | 8 | 0 | 0.002 | 0.000 | 0.006 | not enough data |
| scope | 2 | 0 | 0.002 | 0.001 | 0.000 | not enough data |
| done | 25 | 1 | 0.038 | 0.040 | 0.038 | not enough data |
| all (one per turn) | 29 | 1 | 0.033 | 0.034 | 0.033 | not enough data |

**Secondary, exploratory (also counts "moved on with a new instruction"). Also INCONCLUSIVE.**

| choice | test n | pushbacks | Personify | frontier + notes + cal | always the old rate |
|---|---|---|---|---|---|
| risk | 11 | 9 | 0.377 | 0.383 | 0.339 |
| approach | 8 | 2 | 0.143 | 0.194 | 0.206 |
| scope | 2 | 2 | 0.482 | 0.227 | 0.640 |
| done | 25 | 10 | 0.246 | 0.259 | 0.245 |
| all (one per turn) | 29 | 14 | 0.268 | 0.281 | 0.274 |

## 4. What this does and does not show

- **No kind comes near the pre-registered minimum** (30 cases and 5 redirects). The test window holds
  one real pushback. The pass rule therefore returns INCONCLUSIVE, and no winner can be named.
- **Neither side shows judgment.** On the primary target both sit at the always-guess-the-old-rate
  score (overall 0.033 / 0.034 / 0.033). The differences between the two stacks (about 0.003 or less)
  are noise at this size.
- On the exploratory target Personify is nominally ahead on four of five rows and behind on `scope`
  (2 cases); the intervals are wide and cross zero overall. That is a hint, not a result, and I'd not
  quote it.
- To settle it you'd need a test window with roughly 5+ pushbacks per kind. At your current rate (4
  pushbacks in 108 turns) that is on the order of 100+ more turns per kind, or including more repos.
  I did not widen the repos: that is your consent setting.

## 5. Privacy

The eval sent the notes file (rules, red lines, corrections, approval record) and redacted one-line
choice summaries to the Claude API, behind `--send-history`. The key was read from the environment and
never printed. The cloud runner lives in `src/bench` and is not reachable from the daemon or CLI.
