# `fleetops goodput` on a long-running attempt

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`Math.min(...a)` and `Math.max(...a)` pass every element of `a` as a separate argument. On Node 22 (V8) a spread of
125,000 elements passes and one of 126,000 throws `RangeError: Maximum call stack size exceeded` (measured on Node
22.24.0 with `Math.min(...new Array(n).fill(1))`). The 0.8.0 fix ("inputs past 125,000 items no longer crash") moved
most of fleetops to the loop helpers `maxOf` and `minOf` in `fleetops/src/stats.mjs`, but `fleetops/src/goodput.mjs`
kept five spreads over records whose count grows with the run:

- `splitAttempt()`: the attempt's first step (`Math.min(...mine.map(s => s.t0))`) and last step
  (`Math.max(...mine.map(s => s.t1))`), over every step row of the attempt. A job that logs every one-second step
  passes 125,000 rows after about 35 hours in one attempt.
- `goodput()`: a restarted attempt's time to its first step for the checkpoint advice
  (`Math.min(...st.map(s => s.t0))`), over the same rows.
- `stepsOf()`: a step's slowest rank, its end and its checkpoint save (`Math.max(...ss.map(...))` three times), over
  the rank records of one step. Only a job with more than about 125,000 ranks reaches it.

Every caller of `goodput()` threw with them: `fleetops goodput`, `fleetops tune`, `fleetops tenant-report`, the read
API's `/api/goodput`; the live view catches the error and shows "–" for training goodput with nothing to say why.

Reproduction on main: one 8-GPU placement with 130,000 one-second step records → `goodput()` throws `RangeError` at
`splitAttempt`. A second attempt with 130,000 records after a failed first one, and one step logged by 130,000 ranks,
throw the same.

## Fix

Use `maxOf` and `minOf` from `fleetops/src/stats.mjs` for the five reads. They return exactly what the spreads return
(`-Infinity` / `Infinity` when empty, `NaN` when any value is `NaN`), so every result is unchanged and no `--json`
schema moves. `goodput.mjs` had no imports; it now imports `stats.mjs`, which every copy of fleetops (the `fleetops`
and `fleet-query` skills) already carries.

Left as is: `Math.min(from, ...span.map(a => a.start))` and its `Math.max` twin in `goodput()` spread one job's
attempts, a handful in practice.

## Tests

`fleetops/tests/goodput-long-runs.test.mjs` (new): an attempt of 130,000 steps gives 10 s to the first step and the
exact startup, checkpoint and idle GPU-hours; a restarted attempt of 130,000 steps gives the advice a 30 s restart
cost; one step of 130,000 ranks takes its slowest rank's 3 s as the ideal step. All three fail on main with
`RangeError` and pass with the fix. The existing `goodput.test.mjs` passes unchanged.

## Trade-offs

A loop over 130,000 values costs about the same as the spread; the whole 130,000-step report takes about 0.4 s on the
test machine, most of it grouping steps and the store query, not the min and max.
