# `rca detect` and `incidents open` past about 125,000 failed jobs

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`Math.max(...a)` passes every element of `a` as an argument, and Node 22 throws `RangeError: Maximum call stack size
exceeded` above about 125,000 of them (measured for the 0.8.0 fix, see `docs/design/2026-12-22-power-large-series.md`
and `fleetops/tests/large-inputs.test.mjs`). `detectJobFailures` in `fleetops/src/detect.mjs`, the default (CUSUM)
job-failure detector, kept two such spreads:

- the last bin, when the caller gives no `to`: `Math.max(...jobs.map(j => j.t))` over every failed job the query
  returned. Without `--to` the query runs from the lookback before `--from` (`days` + 1 days, 8 by default) to the end
  of the store, or over the whole store when `--from` is not given either;
- the first bin: `Math.min(firstSeen, ...counts.keys())` over every bin with at least one failure. This one needs more
  than about 125,000 such bins: about 2.4 years of 600 s bins, or under 3 months with `--bin 60`.

`seasonalBaseline` (exported, same file) had a third, `Math.min(...values.keys())`, used only when the caller passes no
`first`; `detectJobFailures` always passes one.

Callers with no `to`: `fleetops rca detect` (with or without `--diagnose`) and `fleetops incidents open`
(`fleetops/tools/cmd/incidents.mjs`). The agent (`src/agent.mjs`) passes `to: now` and the bench (`src/bench.mjs`) an
explicit end, so they were not affected.

Reproduction on main: a `DataStore` with 200,000 failed jobs spread over one week (about 20 a minute) and 200,000 ok
jobs; `fleetops rca detect --store DIR --json` and `fleetops incidents open --store DIR --json` print
`{"error":"Maximum call stack size exceeded"}` and exit 1. With 50,000 failed jobs both run. With `--to` set, the first
spread is skipped and `rca detect` runs.

## Fix

Use `maxOf` and `minOf` from `fleetops/src/stats.mjs`, the loops the 0.8.0 fix introduced. They return exactly what
`Math.max(...a)` and `Math.min(...a)` return for any input (including `-Infinity`/`Infinity` when empty and `NaN` when
any value is `NaN`; pinned in `large-inputs.test.mjs`), so every incident is unchanged: on the 50,000-job store the
`--json` output is byte-identical before and after, and on the 200,000-job store it is byte-identical to a run with
`--to` set to the last failed job's time.

The other spreads in `detect.mjs` stay: each is over one incident's segment, one group of devices or one hang's log
lines, not the whole query.

## Tests

`fleetops/tests/detect-large-store.test.mjs` (new): `detectJobFailures` with no `to` over 200,000 failed jobs equals
the same call with `to` at the last job; `seasonalBaseline` with no `first` over a 200,000-bin map equals the call with
`first` given; and `fleetops rca detect --json` through the CLI on a 200,000-job `DataStore` exits 0 with job-failure
incidents. All three fail on main with the `RangeError` and pass with the fix, in about 2 s together. The fleetops suite
passes unchanged.

## Trade-offs

- `maxOf(jobs.map(j => j.t))` still allocates one array of times; a single pass over `jobs` would not, but the query
  has already materialized every job, so the extra array is small next to it, and the shared helper keeps the code like
  the rest of fleetops.
- 125,000 is V8's limit on this machine's Node 22, not a documented constant; the test uses 200,000 to stay clear of it.
