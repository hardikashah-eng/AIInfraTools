# A window flag `fleetops tenant-report` can't read is a usage error (exit 2), not a page on another window

## Problem

`fleetops/tools/cmd/tenants.mjs` read its window with `opt(k)`, which turns a bare flag into "not given", and with
`time()`, which returns `undefined` for a value that is not a time. So:

- `--to junk`, `--from junk`, and a bare `--to`, `--from`, `--days` or `--month` were dropped and the page covered the
  default window (30 days to the newest data, or to now) with exit 0. Measured on `fleetops demo --training` (run
  2026-12-23): `--to 2026-12-18 --days 2` gives `pretrain` 6,570.7 allocated GPU-hours; `--to junk --days 2` gave the
  two days to now, 12,146.6 GPU-hours, with nothing saying `--to` was dropped. These pages are meant to be sent to
  tenants and to feed billing (`--json`), so a wrong window is a wrong bill.
- `--days abc`, `--days 0` and `--days -3` made the window start at `NaN` or at/after its end, and the command stopped on
  "the window is empty: --from must be before --to" with exit 1, naming neither `--days` nor the value.
- A bad `--month` was exit 1 (an ordinary error), not a usage error.

## Change

`tenantsFlagError(o)` checks every window flag before the store is read, as `logsFlagError`, `kernelsFlagError` and the
open training/qos PRs do in their own files:

- `--month` must be `YYYY-MM` with a month 01–12 (the existing check, now also for a bare flag);
- `--days` must be a plain decimal number above 0 (`/^\d+(?:\.\d+)?$/`, the same rule as the open training PR);
- `--from` and `--to` must be something `time()` reads (ISO time, date, or epoch seconds).

A failure prints `fleetops tenant-report: --FLAG takes … (got "VALUE")` (or `no value`) on stderr, or
`{"error": …}` on stdout with `--json`, and sets exit 2. A `--from` at or after the window's end is also exit 2 and
names both times. The message for `--month` still contains `--month takes YYYY-MM`, which
`fleetops/tests/tenant-report.test.mjs` matches.

## Trade-offs and assumptions

- The checker is local to `tenants.mjs` rather than shared with `training.mjs`, so this change does not depend on, or
  conflict with, the open PR that adds `trainingFlagError` there. A shared helper in `common.mjs` can replace both later.
- All window flags are validated even when `--month` sets the window, so `--month 2026-11 --to junk` is exit 2. A
  valid `--from`/`--to`/`--days` given with `--month` is still ignored, as before; making that combination an error
  would change behaviour for values that read fine, which is out of scope.
- `--days 1e3` and `--days .5` are now refused (write `1000`, `0.5`); `+'1e3'` read them before.
- Impossible calendar dates (`2026-02-30`) are still read as a rolled-over day by `time()`; an open PR fixes that in
  the shared parser.
- Bare `--tenant`, `--tenants` and `--out` are still treated as not given; they are not window flags.

## Checked

- `fleetops/tests/tenant-report-flags.test.mjs` (new): fails on main (3 of 4 tests), passes with the change.
- `fleetops/tests/tenant-report.test.mjs` and the fleetops suite pass unchanged.
