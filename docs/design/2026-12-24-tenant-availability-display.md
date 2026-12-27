# Tenant report: availability is never rounded up onto 100 % or a missed target

Date: 2026-12-24. Scope: `fleetops/src/tenant-report.mjs` (`fleetops tenant-report`), page and `--json`.

## Problem

The tenant page printed availability with `toFixed(3)` at 99.9 % and up and `toFixed(2)` below. Rounding to nearest
put values on boundaries the page then contradicted:

- 0.6 of 144,000 GPU-hours lost to a device fault is 99.99958 %; the page read `Availability 100.000%` beside
  `Lost to failures on our side | 1`.
- 99.89959 % against a 99.9 % target read `99.90% against a 99.9% target: missed`.
- In `--json`, availability is rounded to six decimals, so 0.02 lost GPU-hours in 144,000 (0.99999986) read `1`.

The SLA verdict and the credit already used the unrounded value (fixed earlier, `tenant-sla-unrounded.test.mjs`), so
only what is shown was wrong. This is the same class as `fleetops availability` in PR #392, which rounds down always.

## Decision

- Page: round to nearest as before, except where that lands on 100 % for a value under 1, or on/over the SLA target for
  a value under it; there, round down. Decimals are the usual 3 or 2, or the target's own decimals (at most 4, the
  precision `--json` keeps), so a 99.9999 % target is read against 99.9999 %, never 99.999 % or 100.000 %.
- `--json`: `availability` and `availabilityIfUnknownIsProvider` stay at six decimals, but a value under 1 that rounds
  to 1 is reported as 0.999999.

## Trade-offs

- Rounding down only at the two boundaries (rather than always, as #392 does) keeps every other number on the page and
  the Philly golden file unchanged; always flooring moved 55.56 % to 55.55 % in a hand-built test and
  41.33 % to 41.32 % in the golden file.
- 0.999999 understates a 0.9999999 availability by under 1e-6; reporting 1 overstated it and hid the loss.
- Not changed: goodput is rounded to four decimals in `--json` and can still read 1 (`100.000%` on the page) with a
  sliver lost; in `--json`, a value within 0.00005 % under a target can still be rounded onto
  it at six decimals (the verdict is right; the number is not).
