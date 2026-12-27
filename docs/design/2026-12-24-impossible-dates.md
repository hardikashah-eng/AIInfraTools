# fleetops: an impossible date is a time it cannot read

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`toEpoch` in `fleetops/src/adapters/time.mjs` is the one time reader behind every fleetops command flag that takes a
time (through `time()` in `fleetops/tools/cmd/common.mjs`) and behind the adapters' row timestamps (Kubernetes,
Slurm, Philly, public traces, custom CSV, logs, DRA). For `YYYY-MM-DD[ T]HH:MM:SS[zone]` it called `Date.UTC` with
the fields as written, and for everything else `Date.parse`. Both roll an out-of-range field into the next unit
instead of refusing it (ECMA-262 MakeDay/MakeTime arithmetic; V8's `Date.parse` checks a day only against 31). So:

| input | main | after |
| --- | --- | --- |
| `2026-13-45` (via `time()`, which appends `T00:00:00Z`) | 2027-02-14 | `null` |
| `2026-02-30` (date only, `Date.parse` path) | 2026-03-02 | `null` |
| `2026-02-29 12:00:00` | 2026-03-01 12:00 | `null` |
| `2026-01-01 25:00:00` | 2026-01-02 01:00 | `null` |
| `2026-01-01T23:59:60Z` | 2026-01-02 00:00 | `null` (`Date.parse` refuses it too) |
| `2026-12-09T03:00:00+25:00` | 25 h offset | `null` |
| `2026-12-09 03:00:00 CET` (letter zone not in the table) | `NaN` | `null` |

End to end on main: `fleetops logs --files kern.log --from 2026-13-45 --json` printed `"events": []` with exit 0,
while `--from junk` was exit 2; `fleetops query run --at 2026-02-30` ran on a 2026-03-02 clock.

## Fix

Check before converting, in the shared helper only:

- `realDate(y, mo, d)`: month 1-12 and day 1 to the month's last day, with Gregorian leap years. Applied to the
  strict pattern and, when the string starts with `YYYY-MM-DD`, before the `Date.parse` fallback.
- `realClock(h, mi, se, frac)`: minutes and seconds 0-59, hours 0-23, or exactly `24:00:00` (ECMA-262's date-time
  string format allows it as the end of the day, and `Date.parse` reads it as the next midnight, so it stays).
- A numeric offset's hours 0-23 and minutes 0-59; a letter zone not in the table is `null` instead of `NaN`.

Every case returns `null`, the value `toEpoch` already returned for a string it could not parse. No caller sees a new
kind of value, so no new code path opens: each caller does what it already does for `junk`.

## Who changes

- `fleetops logs --from/--to/--around`: exit 2 naming the flag (its `logsFlagError` check).
- `fleetops query run/ask --at`: refused with "--at takes a time" (its `atOf` check).
- Every other command that reads a time flag (`impact`, `dra-health`, `nvsentinel-coverage`, `whatif`, `capacity`,
  `training`, `availability`, `shadow`, `qos`, `calibrate`, `incidents`, `evidence`, `data query/import/export`,
  `query snapshot`, `serve --now`): an impossible date now does exactly what `junk` does there, checked for `impact
  --at` and `data query --from` (identical output). For several that is still a silent default; open PRs #345, #350,
  #364, #365 and #366 make those flags exit 2 per command, and this change makes their checks catch impossible dates
  too with no extra code.
- Adapters: a row whose timestamp is impossible is read as one with an unreadable time (each adapter's existing
  fallback: the scrape time, `undefined`, or a dropped row). Real exports (Kubernetes RFC 3339, Slurm `sacct`, Philly)
  do not write impossible dates, so this is not expected to change any real import.

`fleetops/src/query/parse.mjs` has its own `toEpoch` for query trees, which uses `Date.parse` and so still reads
`between: ["2026-02-30", …]` as 2026-03-02. It is bundled into the Infrascry/Studio page, so it is left to its own
change (rebuild of the committed dist).

## Trade-offs and assumptions

- `null`, not an exception: the helper's contract is "null when it can't read it", and throwing would turn every
  adapter's per-row fallback into a failed import.
- Leap seconds (`23:59:60`) are refused, as `Date.parse` refuses them; no format fleetops reads writes them (from
  memory: Kubernetes and Slurm timestamps don't).
- Non-ISO strings handed to `Date.parse` (`Feb 30 2026`) still roll over; only `YYYY-MM-DD…` strings are checked.
  None of fleetops' sources write that shape, and parsing English dates is out of scope.
- An unknown letter zone becoming `null` instead of `NaN` is a behaviour change: `NaN` slipped past every `== null`
  check and `??` default; now those apply.
