# Calibration: `--every` that a timer can't keep

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

`fleetops calibrate serving --every SECONDS` re-fits each FleetScope pool on a schedule (`fleetops/docs/CALIBRATION.md`).
`fleetops/tools/cmd/calibrate.mjs` turned the flag into `setInterval(run, +o.every * 1000)` with no check. Node.js
runs an interval whose delay is NaN, below 1 ms or above 2,147,483,647 ms every 1 ms instead
([Node.js timers](https://nodejs.org/api/timers.html#settimeoutcallback-delay-args): "When `delay` is larger than
`2147483647` or less than `1` or `NaN`, the `delay` will be set to `1`"). Each run appends calibration records and
rewrites `--profile` and `--graph-out`. Reproduced on main with a one-pool graph and an empty temp store, killed after
2 s:

| `--every` | fits in 2 s |
|---|---|
| `0` | 1,495 |
| `abc` | 1,533 |
| `0.0001` | 1,513 |
| `3000000` (34.7 days; Node prints `TimeoutOverflowWarning`) | 1,540 |
| `1` | 2 |

With serving records, each of those fits writes one calibration record per pool, so the store grows by thousands of
records a second until the disk is full. A bare `--every` was read as 1 s and announced as "re-fitting every true s".

## Fix

A local check in `calibrate.mjs` (`everySeconds`): `--every` takes a number of seconds from 1 to 2,147,483. Anything
else (no value, not a number, 0, negative, under 1, over the ceiling, `Infinity`) prints
`error: --every takes the seconds between re-fits, from 1 to 2147483 (about 24.8 days), such as 3600 for hourly; got "abc"`
(or `{"error": …}` with `--json`) and exits 2 before the first fit, so no calibration record is written.

- **Floor, 1 s.** The fit window is taken in whole seconds (`Math.floor(Date.now() / 1000)`), so a re-fit sooner than
  a second fits the same window again and only adds duplicate records.
- **Ceiling, 2,147,483 s.** `floor((2^31 − 1) ms / 1000)`, the longest whole-second delay Node.js keeps (source above).

## Trade-offs and assumptions

- Refuse rather than clamp (as `pull k8s --every` clamps to at least 15 s): a clamp would change a schedule the
  person wrote without a word, and the help says `--every SECONDS`. The message gives `3600` as the example.
- Sub-second values such as `0.5` used to work (a re-fit every 500 ms) and are now refused, for the reason above.
- Duration suffixes (`1h`) are not read; they never were (`+'1h'` is NaN, so they looped every 1 ms). Reading them
  would be a feature, not this fix.
- Exit 2 is set locally (`process.exitCode = 2`) because the CLI's shared error path exits 1 and its file is being
  changed by another open PR (#332, which adds a `usageError` helper); this can move to that helper once it merges.
- The store directory is still opened (and created if missing) before the check, as for every fleetops command.

## Not changed

No `--json` shape change for valid input. `calibrate benchmarks`, `drift` and `apply` don't take `--every`.
`fleetops/tools/cmd/help.mjs` is left as is (an open PR edits it); the range is in `fleetops/docs/CALIBRATION.md`.
