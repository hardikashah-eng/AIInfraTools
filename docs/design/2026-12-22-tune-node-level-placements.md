# fleetops tune: flaky nodes on node-level placements

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`fleetops tune` recommends draining nodes that share in far more failed attempts than their share of the GPU-hours
(`flaky-nodes`). The expected failures for a node are `attributed × node GPU-hours / all GPU-hours`, and a node is
named only when that expectation is above 0.

A placement record has two forms (`fleetops/src/schema.mjs`): `devices: [{ node, gpu }]`, or `node` plus `gpuCount`
when the GPUs are not named. fleetops writes the second form for every Kubernetes pod that requests GPUs through a
device plugin resource (`fleetops/src/adapters/live.mjs`: `node: p.spec.nodeName, gpuCount: req`). Other readers of
placements already count it (`goodput.mjs`, `optimize.mjs`, `export.mjs`, `whatif.mjs` use `devices.length ||
gpuCount`).

`tune` did not. It added `(end − start) × devices-on-this-node` per node, which is 0 for a node-level placement, and
it blamed a failed job on its placement's device nodes, not on `placement.node`. On a Kubernetes-fed fleet every node
had 0 GPU-hours, `totH` was 0 and the check returned nothing however often one node failed. `tune holdout` re-ran the
same check through a second copy of the code (`nodeFailures`), which also left out `job.nodes`, so even on device-level
data a failure known only from the job record counted in sample and not out of sample.

Reproduction on main: the device-level fleet of `fleetops/tests/tune.test.mjs` (20 nodes × 8 GPUs, n07 failing 40%
of its jobs, the rest about 3%) with each placement written as `{ node, gpuCount: 8 }` instead: no `flaky-nodes`
recommendation, and no holdout row. With `devices`, n07 is named and holds out of sample at 7.3×.

## Fix

One function, `nodeFailures(store, from, to)` in `fleetops/src/tune.mjs`, used by both `tune` and `tune holdout`:

- a placement's GPUs per node come from `devices` (entries without a node are skipped); with no device names, all of
  `gpuCount` (or `gpus`) count on `placement.node`, as `goodput.mjs` reads it;
- a failed job is blamed on `job.node`, else on its placement's nodes and `job.nodes`.

Device-level placements give the same numbers as before (the existing `tune.test.mjs` case is unchanged).

## Trade-offs and assumptions

- A node-level placement with no `gpuCount` and no `gpus` counts 0 GPU-hours, as in `goodput.mjs`; `optimize.mjs`
  counts 1 instead. Kubernetes placements always carry `gpuCount` (a pod without a GPU request is not written), so
  this only matters for hand-written records.
- A placement that has both `devices` and `node` uses `devices` only. Before, `placement.node` was added to the node
  list with the GPU count of its devices on that node (0 when it was not among them); the result is the same.
- The holdout now blames `job.nodes`, which changes its out-of-sample counts on data that uses that field. That is
  the point: in-sample and out-of-sample now count the same way.

## Tests

`fleetops/tests/tune-node-level-placements.test.mjs` (all three fail on main): node-level placements find n07 with the
same title and evidence as the device-level fleet; the holdout holds on node-level placements; a failed job known
only by `job.nodes` counts in the holdout.
