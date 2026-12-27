# fleetops data rollup: the day a run rolls up part of is rolled up again on the next run

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`fleetops data rollup` (`fleetops/src/retention.mjs`, `rollup()`) writes one device record per GPU per minute
(`rollup-60/`) and per hour (`rollup-3600/`) for each raw device day. It skipped every day the rollup store already
had:

```js
const done = new Set(rs.days('device'));
for (const d of days || store.days('device')) {
  if (!days && done.has(d)) continue;
```

The raw store's days include the day the run happens in. The shipped retention CronJob
(`fleetops/deploy/fleetops.yaml`; the Helm chart's `fleetops.retention.schedule` default is the same) runs
`data rollup` and then `data compact --raw-days 7 --apply` at `17 3 * * *`. So, on main:

1. Night 1, 03:17: the day's file holds 00:00–03:17. The run rolls that up and the rollup store now has the day.
2. Night 2: the day is in `done`, so it is skipped. The samples from 03:17 to midnight never reach a rollup.
3. Seven days on, `compact` calls `rollup()` (same skip), then drops the raw day.

From then on that day's hourly and minute rollups hold its first few hours and nothing else. With the controller's
clock in UTC that is about 20 of every 24 hours of device samples gone for good, every day, on every store run with
the shipped manifests. Reproduced on main with a JSON-lines store: three hours, rollup, the other 21 hours, rollup;
`rollup-3600` held 3 of 24 hours for the day.

## Change

`rollup()` rolls the newest day the rollup store already has once more (when its raw samples are still there): it drops
that day's rollup and writes it again from the raw day. Older rolled-up days are skipped as before.

Why the newest day only: a run rolls up every raw day up to the newest one, so at that time every day but the newest had
already ended. Only the newest can have been rolled up while it was still being written.

`days` given explicitly works as before (each listed day is rolled up again). The DuckDB path (`rollupDay`) takes the
same branch, since the choice of days is made before it.

## Tests

`fleetops/tests/rollup-partial-day.test.mjs` (new; all three fail on main):

- a partial day rolled up, the rest of it written, a second rollup: all 24 hours, no hour twice; then `compact --apply`
  ten days later drops the raw day and the hourly rollup still holds all 24 hours;
- three whole days: a second run rolls only the newest again; once that day's raw file is gone, nothing is rolled and
  its rollup stays;
- the same through the CLI (`fleetops data rollup --steps 3600 --store DIR`).

`fleetops/tests/cli-areas.test.mjs` asserted that a second `data rollup` prints "nothing new to roll up", which is the
behaviour this fixes; it now asserts that a second run rolls up only the newest day, once per step.

## Trade-offs and assumptions

- Each run now re-reads one raw day it may already have rolled up completely (when the last run happened after the day
  ended, or no new data came since). At the scale measured in `fleetops/docs/SCALE.md` that is one day's rollup per
  step per run (the hourly rollup of a 10,000-GPU day took 1 min 51 s there). Telling a complete day from a partial
  one would need either a manifest field (when the day was rolled up) or a count of the raw day; both cost more code or
  the same scan. Not done.
- Samples that arrive late for a day older than the newest rolled-up day (a backfill, an import of old data) are still
  not rolled up unless `rollup` is given that day. That was so before and is unchanged.
- The CronJob's schedule has no `timeZone`, so it runs on the controller's clock; the store's days are UTC. The fix does
  not depend on either.
