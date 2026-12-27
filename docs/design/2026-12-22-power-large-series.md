# `fleetops power` on a long window of samples

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`Math.max(...a)` and `arr.push(...a)` pass every element of `a` as a separate argument. On Node 22 (V8) a spread of
125,000 elements passes and one of 130,000 throws `RangeError: Maximum call stack size exceeded` (measured on Node
22.24.0 with `Math.max(...new Array(n).fill(1))` and `[].push(...)`). The 0.8.0 fix ("inputs past 125,000 items no
longer crash") moved most of fleetops to the loop helpers `maxOf` and `minOf` in `fleetops/src/stats.mjs`, but
`fleetops/src/power.mjs` kept three spreads over unbounded series:

- `jobs()`: the job's power limit is `Math.max(...samples.map(x => x.powerLimitW || 0))`, falling back to
  `Math.max(...samples.map(x => x.powerW))`, where `samples` is every device sample of every GPU in the placement in
  the window. 8 GPUs scraped every 15 s pass 125,000 samples after 125,000 / 8 × 15 s ≈ 2.7 days, so
  `fleetops power jobs` and `fleetops power plan` (which calls `jobs`) over a week of one 8-GPU job threw.
- `report()`: `perSku.get(s).push(...m.values())` spreads one node's bins, and `peakKw: Math.max(0, ...kws)` spreads a
  group's bins. With the default 300 s bin that is over 400 days; with a small `binS` (1 s bins over about 36 hours) it is
  reached in an ordinary window.

Reproduction on main: one placement of 8 GPUs with 20,160 samples each (3.5 days at 15 s) → `PW.jobs()` throws
`RangeError`. One GPU with 140,000 one-second bins → `PW.report(..., { opts: { binS: 1 } })` throws.

The agent's own power check (`fleetops/src/agent.mjs`) plans over a 900 s window by default, so it was not affected.

## Fix

Use `maxOf` from `fleetops/src/stats.mjs` for the two limit reads and the peak, and push each node's bins in a loop.
`maxOf` returns exactly what `Math.max(...a)` returns, `-Infinity` when empty and `NaN` when any value is `NaN`, so
`|| tdpOf(...)` and `Math.max(0, …)` keep their fallbacks and every result is unchanged.

The other spreads in the file stay: `fit()` spreads one GPU's power-limit levels, and the plan summary and `verify`
spread a group's chosen jobs and stages; each is a handful of items.

## Tests

`fleetops/tests/power-large-series.test.mjs` (new): `jobs()` over 161,280 samples gives the highest exported limit
and, with no limit and an unknown chip, the highest draw; `report()` over 140,000 bins gives the peak and the per-SKU
p95. Both fail on main with `RangeError` and pass with the fix. The existing `power.test.mjs` and
`power-real.test.mjs` pass unchanged.

## Trade-offs

None in results. The loop is O(n) like the spread and avoids building an argument list of n values.
