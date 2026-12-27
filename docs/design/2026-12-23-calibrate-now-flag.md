# Calibration: a `--now` or `--isl` that isn't a number

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

`fleetops/tools/cmd/calibrate.mjs` read `--now` as `o.now ? +o.now : Math.floor(Date.now() / 1000)` (once for
`benchmarks`, `drift` and `apply`, once more inside `serving`) and `--isl` as `o.isl ? +o.isl : 300`, with no check.
The argument parser gives a flag with no value as `true`. Reproduced on main with an empty temp store holding one
MLPerf-style 8×H200 benchmark run (the fixture `fleetops/tests/calibrate.test.mjs` uses), every case exit 0:

| Flag | What happened |
|---|---|
| `--now` (no value) | `+true` is 1: the profile's `generatedAt` was 1 and the calibration record's `t` was 1, filed under `calibration/1970-01-01.jsonl` |
| `--now 2026-12-01` | `+'2026-12-01'` is NaN: `generatedAt` printed and written as `null`; the store refused the record (`t` not a number) and the command said nothing, so `--profile` was written and no calibration record was kept |
| `--isl` (no value) | the sizer assumed a mean input of 1 token |
| `--isl abc` | "mean input NaN tokens assumed" and "spec-sheet model Infinity → calibrated Infinity" GPUs |

`calibrate drift --now` dated each drift record the same wrong way.

## Fix

`calibrateFlagError(o)` in `calibrate.mjs`, run first in `calibrate()`: `--now` takes epoch seconds (`/^\d+(\.\d+)?$/`)
and `--isl` a number of tokens above 0. Anything else throws main's `usageError` (from `cmd/common.mjs`), so the CLI
prints `error: fleetops calibrate benchmarks: --now takes epoch seconds, such as 1795154400 (got "2026-12-01")` (or
`{"error": …}` with `--json`) and exits 2 before any fit, profile write or record append. The table-of-flags shape is
the one open PR #346 uses for `fleetops power`, and the `--now` wording matches it.

## Trade-offs and assumptions

- **Epoch seconds only, not dates.** `--now 2026-12-01` is refused, not read as midnight UTC, even though `--from` and
  `--to` take dates through `time()`. This matches `fleetops power --now` (#346) and `aiinfra enterprise --now`
  (#349) and keeps the change a fix rather than a new input format. Reading dates would be a small follow-up.
- **`--isl 0` is refused.** A mean input of 0 tokens has no meaning for the sizer; the default stays 300 (the existing
  default in `calibrate.mjs` and `src/calibrate.mjs`, an assumption the profile already labels as such).
- **Fractional seconds are accepted** (`1795154400.5`), as before and as #346 does; record `t` is then fractional.
- **Checked for every subcommand,** including `apply`, which doesn't use `--now`; a bad value there is still a typo
  worth reporting.
- The store directory is still opened (and created if missing) before the check, as for every fleetops command.

## Not changed

No `--json` shape change for valid input. `--holdout` already has its own range check in `src/calibrate.mjs` (a bare
`--holdout` reaches it as 1 and exits 1 with "got 1"; left as is). `fleetops/tools/cmd/help.mjs` doesn't list `--now`
for calibrate and is left alone.
