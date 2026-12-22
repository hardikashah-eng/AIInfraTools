# A tenant just under its SLA target read as meeting it (`fleetops tenant-report`)

Date: 2026-12-21. Fix to AIT-19 (the per-tenant SLA and goodput report, [design](2026-12-21-tenant-sla-report.md)).

## Problem

`fleetops/src/tenant-report.mjs` rounded availability to four decimals (`r4`, 0.01 %) and then judged the SLA on the
rounded number: `met` is `availability × 100 ≥ target`, and a credit tier applies when `availability × 100 < below`.
SLA targets and tiers are written with two decimals of a percent (99.95, 99.9), which is the same grid as four decimals
of a ratio, so rounding moves a value just under a target onto it.

Reproduction on `main` (`fleetops/tests/tenant-sla-unrounded.test.mjs`): 10 GPUs run 1,000 h and finish; one GPU's only
attempt dies on a device fault after 5.49 h. Availability is 1 − 5.49 / 10,005.49 = 99.9451 %. With a 99.95 % target, a
10 % tier below 99.95 and a 1,000 bill, `main` reports `availability: 0.9995`, `met: true`, `creditPercent: 0`,
`credit: 0`, and the page reads "Availability 99.950% against a 99.95% target: met". The tenant is owed 100. The same
happens at a lower tier: 99.8960 % rounds to 99.90 % and misses the 99.9 % tier (10 % instead of 25 %).

## Fix

- `sla()` gets the unrounded availability (`exact`), so the target and every tier are compared with the real value. The
  existing `1e-9` tolerance stays: it absorbs float noise when availability sits exactly on a target (1 − 5 / 10,005).
- `availability` and `availabilityIfUnknownIsProvider` are reported to six decimals (0.0001 %), so the page, which
  prints three decimals of a percent above 99.9 %, shows 99.945 % next to "missed" instead of 99.950 %.

## Trade-offs and assumptions

- The JSON values change precision (0.5556 → 0.555556 in the hand-built test). `fleetops tenant-report` has no
  `--json` schema under `schemas/`, so no schema moves; a consumer that compared the four-decimal value exactly would
  see more digits.
- The page can still show a value that rounds onto the target (99.9499996 % prints as 99.950 %) next to "missed": the
  word is the verdict, and six decimals keep that to values within 0.0000005 of the target.
- Goodput is still rounded to four decimals; it is not compared with any contract term.
- Assumed: an SLA measures availability exactly as the agreement's formula gives it, without rounding in the provider's
  favour. An agreement that defines its own rounding would need a setting; none is added.

## Checked

- The new tests fail on `main` (`met` true instead of false; tier 10 instead of 25) and pass with the fix.
- `fleetops/tests/tenant-report.test.mjs`, including the Philly-week golden page, passes unchanged apart from the
  hand-built availability's extra digits.
