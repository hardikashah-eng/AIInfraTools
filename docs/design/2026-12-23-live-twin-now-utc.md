# Live twin: `--now` without a zone is UTC, and unusable flag values are refused

Date: 2026-12-23. Status: draft PR.

## Problem

`fleetscope/tools/live-twin.mjs` forecasts request rate from a history and, with `--now`, backtests a past moment:
history up to `--now` is forecast, what came after is scored. It read `--now` with `Date.parse`. For a date-time with
no offset, ECMAScript's date-time string format takes the machine's local time zone (a date alone is UTC). So the same
command gave different answers on different machines. Reproduction on `main`, the sample week, `--now 2026-11-17T12:00:00`:

| `TZ` of the machine | forecast from (UTC) | printed clock (`--utc-offset` 0) |
|---|---|---|
| UTC | 2026-11-17 12:00 | 12:00 |
| America/Los_Angeles | 2026-11-17 20:00 | 20:00 |

The printed clock is `--utc-offset` hours from UTC (default 0), so a machine in Pacific time forecast eight hours later
than the time it was given and printed that later hour. A CronJob container is usually UTC and a laptop is not, so a
backtest on a laptop disagreed with the same one in the cluster.

The same option block read the other numbers with `+value` and no check:

| input on `main` | result |
|---|---|
| `--now garbage` | exit 2, "Need at least a few points of history" (the date was the problem) |
| `--hours abc` | exit 2, "Cannot read properties of undefined (reading 'v')" |
| `--utc-offset abc` | exit 0, every time printed on the UTC clock, alerts to `--webhook` too |
| `--days abc` (with `--prom`) | a `query_range` with `start=NaN` |

## Change

- `--now`: a date-time without a zone (`2026-11-17T12:00`, `2026-11-17 12:00:00`) is read as UTC; one with `Z` or an
  offset, and a bare date, read as before; epoch seconds are accepted (the JSON output's `now` is epoch seconds).
  Anything else is exit 2 naming the flag. UTC matches the tool's own clock default and fleetops' `--from`/`--to`
  (`fleetops/src/adapters/time.mjs`, `toEpoch` with `tz = 'utc'`).
- `--hours` must be a number above 0; values are still clamped to 1–12 as before (a value above 12 runs 12 hours, as
  the output says).
- `--utc-offset` must be a number from -12 to 14, the span of civil UTC offsets (Etc/GMT+12 and Pacific/Kiritimati in
  the IANA time zone database; from memory). Half and quarter hours still work.
- `--days` must be a number above 0.
- A flag given with no value (`--now` last on the line) is exit 2.

`fleetscope/docs/LIVE.md` says how `--now` is read. Tests: `fleetscope/tests/live-twin-flags.test.mjs` runs the tool
under `TZ=UTC`, `America/Los_Angeles` and `Asia/Kolkata`; it fails on `main`.

## Trade-offs and assumptions

- Someone who relied on a zone-less `--now` meaning their laptop's local time now gets UTC. The clock the tool prints
  was always UTC plus `--utc-offset`, so the old reading never matched what it printed; giving the zone (`Z`, `-08:00`)
  is unaffected.
- `--days` is checked even when no `--prom` is given (where it is unused), so `--sample --days 0` is now an error. One
  rule for every run is simpler than a rule per source.
- `--hours 0` and negative hours used to run one hour; they are now refused. Above 12 still clamps rather than refuses,
  to keep scheduled jobs that pass a larger value running.
- `--band` other than `hi` still means the expected forecast; not changed here.
- The browser page's Live panel (`fleetscope/src/forecast.js`, bundled into `dist/index.html`) is not changed.
