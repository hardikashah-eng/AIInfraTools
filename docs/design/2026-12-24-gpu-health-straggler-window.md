# gpu-health analyze: stragglers from step timings count only the window that ends at `--now`

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`gpu-health analyze` reports on a window `[now - days, now]`; `now` is `--now` when given, otherwise the last
sample's time. Health and risk (`src/health.mjs`) and the per-job stats and savings (`gpuStats` in
`src/efficiency.mjs`, `s.t >= from && s.t <= to`) keep to that window. Straggler detection from step timings did not:

```js
// src/analyze.mjs
const stragglers = [...stragglersFromSteps(steps, jobs)];
// src/efficiency.mjs, per rank
med(arr.slice().sort((a, b) => a.step - b.step).slice(-(opts.lastSteps || 50)).map(x => x.computeMs))
```

Each rank was judged on its last 50 steps in the whole `--steps` file, wherever they fall in time. The step records
carry `t` (`{ job, rank, step, t, computeMs }`, gpu-health README, "Inputs"), but it was never read. With `--now`
before the last step record (replaying an earlier week from a longer export, or analyzing the week of an incident):

- a rank that slowed down only after `--now` was named a straggler of the window, which then fed a `fix-straggler`
  recommendation (`swap-at-checkpoint`, with a weekly saving) and a `deep-diag-next-boundary` action on that GPU;
- a rank that was slow through the window but ran at speed afterwards (swapped or cooled) was missed.

Reproduced on main with `gpu-health demo --now 1795003200` for samples and jobs and a hand-made `steps.jsonl` of 400
one-minute steps of `train-llm`'s 16 ranks, `analyze --now 1794991200` (200 minutes before the last step):

| rank 2 slow (1030 ms vs 820 ms) | main | this change |
| --- | --- | --- |
| only after `--now` | straggler `n1/2`, slowdown 1.25, deep-diag action | none |
| only up to `--now` | none | straggler `n1/2`, slowdown 1.26, deep-diag action |

## Fix

`stragglersFromSteps(steps, jobs, opts)` takes `opts.from` / `opts.to` (epoch seconds, inclusive at both ends, as in
`gpuStats`) and skips step records outside them before grouping; `analyze()` passes the report window. The last-50
rule then applies within the window. The one-line call change in `analyze.mjs` sits two lines below the lines
draft PR #379 adds there; `git merge-tree` against that branch is clean.

## Trade-offs and assumptions

- **A step with no numeric `t` is kept.** The README documents `t`, but a hook that leaves it out could not be placed
  in time; dropping such records would silently turn off step-based detection for those files. Kept as before, so
  for them a replay can still see later steps.
- **Without `--now`, older steps now drop out too.** A job whose steps all end before the window start is no longer
  named; before, its last 50 steps counted however old. That matches the per-job stats, which already skip such a job.
- **No warmup cut.** `analyzeJobs` skips each job's first `warmupMin` minutes; step timings never did, and this change
  doesn't add it (the median of 50 steps is robust to a few slow first steps, and it would change results without
  `--now`).
- **Utilization fallback unchanged.** `stragglersFromUtil` already works on the windowed per-job stats.
- **No `--json` shape change**; values change only as described.

## Tests

`gpu-health/tests/straggler-window.test.mjs` (three of the four fail on main):

- `--now` before rank 2 slows down: no step-timing straggler, no `fix-straggler` recommendation, no straggler action;
- `--now` while rank 2 is slow and later steps are healthy: `n1/2` is named and a `fix-straggler` recommendation targets it;
- without `--now`: the latest steps decide, as before (passes on main too, kept as a guard);
- `stragglersFromSteps` bounds directly: no bounds unchanged, `[from, to]` inclusive, steps with no `t` kept.
