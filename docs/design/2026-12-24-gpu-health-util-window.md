# gpu-health analyze: effective utilization and coverage count only the window that ends at `--now`

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`gpu-health analyze` reports on a window `[now - days, now]`. `now` is `--now` when given, otherwise the last
sample's time. Every part of the analysis but two keeps to that window:

- health and risk (`src/health.mjs`): `s.t > now - lookback && s.t <= now`;
- per-job stats and savings (`src/efficiency.mjs` `gpuStats`): `s.t >= from && s.t <= to`.

The two that don't are in `src/analyze.mjs`:

```js
const inWin = samples.filter(s => s.t >= window.from && allocated.has(s.node + '/' + s.gpu)); // effectiveUtil
coverage: coverage(samples.filter(s => s.t >= window.from), cfg),
```

There is no upper bound. Without `--now` that is harmless: nothing is later than the last sample. With `--now`
before the last sample (replaying an earlier week from a longer export, or analyzing the week of an incident), the
"Effective utilization" tile of the report (`summary.effectiveUtil` in `analysis.json` and `--json`) averages in every
sample after `--now`, and the "Telemetry coverage" table (`coverage`) counts devices and fields that only reported
after it.

Reproduced on main with two GPUs of one job, 80% tensor-active up to `--now` and idle for the day after it:
`gpu-health report` printed `Effective utilization 40%` for the window ending at `--now`, while the job-usage table in
the same report said `80% / 80%`. A node of another vendor that only started reporting after `--now` got a coverage row.

## Fix

One predicate in `analyze()`: `inWindow = s => s.t >= window.from && s.t <= window.to`, used by both filters. The
bounds are inclusive at both ends, as in `gpuStats`, so the same samples feed the fleet figure and the per-job figures.

## Trade-offs and assumptions

- **Only the window, not each job's run.** `effectiveUtil` still averages every in-window sample of a GPU that some
  job lists, including samples from before that job started or after it ended (the doc comment says "allocated GPUs
  only"). Restricting to each job's `[start, end]` would change the figure for ordinary runs without `--now` too; that
  is a separate decision, left out of a bug fix.
- **Coverage follows the same window.** A vendor whose exporter only appeared after `--now` disappears from the table
  for that window. That is the point of the fix, but a reader comparing two replays will see the table change.
- **Steps are not filtered.** `stragglersFromSteps` reads every step record given, with no time bound; it looks at the
  last 50 steps of each rank, so a replay with later step records can still name a straggler from after `--now`. Not
  changed here (it is a separate input file and a separate decision); listed as a suspected follow-up.
- **No `--json` shape change**, only values when `--now` is before the last sample.

## Tests

`gpu-health/tests/summary-window.test.mjs` (the first two fail on main: `effectiveUtil` is 0.40 and coverage lists the
AMD node):

- with `--now` mid-series, `summary.effectiveUtil` is 0.8, equal to the job's `effP50`, and the Markdown tile reads 80%;
- coverage lists only the vendor that reported inside the window;
- without `--now`, the window ends at the last sample and every sample counts (about 0.40, both vendors listed).
