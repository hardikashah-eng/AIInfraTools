# `rca detect --method threshold`: one latency incident per metric, not one per window

Date: 2026-12-21. Status: draft PR.

## Problem

`detectServingRegressions` (`fleetops/src/rca.mjs`), the fixed-threshold detector behind `fleetops rca detect
--method threshold`, walks a pool's serving windows in time order and checks TTFT p99, then TPOT p99. A window above
the limit was merged into `out[out.length - 1]`, the last incident opened for any metric, only when that incident had
the same pool and metric. When both metrics are above their limits, the last incident alternates between them, so the
check never matches and every window opens two new incidents.

Reproduction on `main`: one pool, 5-minute windows, TTFT p99 at 3 s and TPOT p99 at 0.2 s for one hour against
targets of 1 s and 0.1 s gives 24 incidents (`latency:chat:ttftP99@14:00`, `…tpotP99@14:00`, `…ttftP99@14:05`, …)
instead of 2. With `--diagnose`, each becomes a stored diagnosis, and each id opens its own entry in the incident
workflow. A regression in one metric alone merged correctly, which is why the existing test (TTFT only) passed.

The default detector (`detect.mjs`, CUSUM) loops metric by metric and was not affected.

## Change

Each pool keeps its open incident per metric (a `Map` from metric to incident). A window above the limit extends that
metric's open incident when it is within two windows of its end, else opens a new one, as before. Incidents are still
appended in the order they open, so the output order is unchanged for every input that used to merge.

## Trade-offs and assumptions

- The two metrics stay separate incidents, as they were meant to; folding TTFT and TPOT of one pool into a single
  incident is what `groupIncidents` does for the default detector, and the threshold path has never grouped. Not
  changed here.
- The merge gap (two windows) and the limits are unchanged.
- `--json` shape is unchanged; only the number of incidents changes.

## Checked

- New test in `fleetops/tests/rca.test.mjs`: both metrics above target for an hour give exactly two incidents with
  the right windows and peaks, with targets, without targets (1.5 × the trailing median), and through the CLI. It
  fails on `main` (24 incidents).
- fleetops' suite.
