# `fleetops availability` rounded a model just under its SLO up to it

Date: 2026-12-24. Fix to `fleetops availability` (availability per gateway model, [docs](../../fleetops/docs/AVAILABILITY.md)).
The same class of bug as the tenant report's ([2026-12-21-tenant-sla-unrounded.md](2026-12-21-tenant-sla-unrounded.md)).

## Problem

`fleetops/src/availability.mjs` rounded every availability to four decimals of a ratio (0.01 %). SLOs are written on
that same grid (99.5, 99.95, 99.99), so rounding moves a value just under an SLO onto it:

- the worst periods were chosen with the rounded value (`x.availability < target`), so a day below the SLO that rounded
  up to it was never one of the `worst`;
- a model's `met` was computed unrounded, but its printed availability was the rounded one, so a breached model read
  `BREACHED 99.990%` next to `against a 99.990% SLO`;
- a model with a few failures in a large volume read `availability: 1` and `100.000%`.

The text report also rounded half-up again (`toFixed(3)` above 99.9 %, `toFixed(2)` below), so 99.496 % against a
99.5 % SLO printed `BREACHED 99.50%`.

Reproduction on `main` (`fleetops/tests/availability-rounding.test.mjs`, one day of 100,000 requests per model):

| failed | true availability | SLO | `main` printed | JSON on `main` |
|---|---|---|---|---|
| 14 | 99.986 % | 99.99 % | `BREACHED 99.990%`, the day missing from the worst days | 0.9999 |
| 4 | 99.996 % | 99.5 % | `met 100.000%` | 1 |
| 504 | 99.496 % | 99.5 % | `BREACHED 99.50%` | 0.995 |

## Fix

- A period is one of the `worst` when its unrounded availability is below the SLO.
- `availability` on models, periods, low-volume models, `fleet` and `fleet.withAll` is kept to six decimals (0.0001 %),
  as the tenant report does.
- The text report rounds a percentage down, never up, at the same precision as before (three decimals above 99.9 %, two
  below), with a 1e-6 nudge so that a value exactly on a decimal (99.95 %) does not print one step lower after float
  error.

## Trade-offs and assumptions

- Rounding down in the text means a met model can print a hair lower than its true value (99.9969 % prints 99.996 %).
  The choice is deliberate: an availability report that rounds up can show a breach at or above its SLO, or a model
  with failures at 100 %; one that rounds down cannot.
- The JSON keeps half-up rounding at six decimals, matching the tenant report; a model within 0.00005 % of 100 % can
  still read 1 there. `met` and `worst` never use the rounded number.
- `--json` values change precision (0.9907 → 0.990688 in the existing SwissAI test). There is no schema for
  `fleetops availability` under `schemas/`, so no schema moves.
- The SwissAI figures in `fleetops/docs/AVAILABILITY.md` and `validation/public/swissai.md` were measured with the
  old rounding; rounding down can move a printed last digit by 0.01. They were not re-run (the trace is not in the
  repository) and are left as written.
- `budgetSpent`, `burnRate` and request counts keep their rounding: none is compared with the SLO.
