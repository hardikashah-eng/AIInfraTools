# Calibration: `--holdout` outside 0 to 1

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`fleetops calibrate serving --holdout SHARE` keeps the latest share of each pool's serving records out of the fit and
checks the fit against them (`fleetops/docs/CALIBRATION.md`). `calibrateServing` in `fleetops/src/calibrate.mjs` found
the cut as `mine[Math.floor(mine.length * (1 - holdout))].t` and never checked the share; the CLI passes `+o.holdout`
unchecked. On main, with four serving windows for one pool:

- `--holdout 25` (a percentage where a fraction is expected) or `1.5`: the index is negative, so the record is
  `undefined` and the command stops with `TypeError: Cannot read properties of undefined (reading 't')`.
- `--holdout 1`: the cut is the first record, nothing is left to fit, so the fit falls back to every record and the
  "held-out" check runs on the very records it was fitted on, and can report a pass that proves nothing.
- `--holdout -0.25`, `--holdout abc` (NaN): treated as no holdout, silently.

## Fix

`calibrateServing` refuses a holdout that is not a finite number in [0, 1) with an `Error` naming the flag, what it
takes and the value it got. The CLI already prints a thrown error as `error: …` and exits 1, and with `--every` the
first run happens before the interval starts, so a bad share stops the command at once instead of failing every hour.
0 (the default) still means no holdout.

## Trade-offs and assumptions

- Refuse rather than clamp or read `25` as 25%: guessing which the person meant could fit on the wrong window without a
  word. The message gives `0.25` as the example.
- A string such as `'0.25'` passed to the library is refused (the CLI converts with `+`); library callers pass numbers
  in the existing tests and code.
- Not changed: a share below 1 can still leave a pool with no record before the cut when it has few records (for
  example 0.9 of 4 windows), in which case the fit still falls back to every record and the held-out check overlaps
  it. That is a separate change (it alters results for valid input); noted in the PR.

## Not changed

No `--json` shape changes; valid shares give the same output as before. `calibrate benchmarks` and `calibrate drift`
are untouched.
