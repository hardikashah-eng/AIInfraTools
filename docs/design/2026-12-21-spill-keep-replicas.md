# Spillover: keep an on-demand replica running past its minimum run while it is needed

Date: 2026-12-21. Status: draft PR.

## Problem

`aiinfra inference spill` (`inference-ops/src/spill.mjs`, `simulate`) tracks each running on-demand cloud replica by
the time its minimum run ends. Each interval it dropped every replica whose minimum run had ended, then started
`want − (replicas still inside their minimum run)` fresh ones. A replica still needed after `min_hours` was therefore
stopped and started again in the same interval:

- it was counted in `replicaStarts` again;
- it served only `1 − startup_min / dt` of the interval, as a just-started replica does, and the API took the rest.

With `min_hours: 1` (the example's and the default) and hourly points, every hour of steady overflow paid a fresh
startup. Reproduction on `main`: 20 req/s of overflow for four hours, two 10 req/s replicas, `startup_min: 30`,
`min_hours: 1` gives 8 starts and 40 request-hours/s at the API, against 2 starts and 10. On
`examples/spill-demand.csv` the cheapest plan's API cost is $1,721 a year instead of $1,275, which also skews the
comparison between strategies and the "one more on-prem replica" answer.

## Change

Each interval, replicas inside their minimum run keep running (as before); replicas past it keep running while they
are still wanted (up to `want` in total), and only the rest stop. Fresh starts are `want` minus what keeps running.
A replica not needed in some interval after its minimum run still stops, and a later need starts it again with its
startup, as before.

## Trade-offs and assumptions

- A replica past its minimum run is stopped the first interval it is not wanted. Real autoscalers wait a cooldown
  (minutes) before scaling down; at interval granularity that is the same, and a cooldown longer than an interval is
  not modelled.
- Unchanged: a startup longer than one interval only costs the first interval (the replica counts as serving from the
  second). Worth a follow-up at 5- or 15-minute points with long startups.
- The `--json` shape is unchanged; only values move.
