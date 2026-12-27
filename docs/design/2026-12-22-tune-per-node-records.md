# fleetops tune: flaky nodes for jobs written as one placement per node

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`fleetops tune`'s `flaky-nodes` check (and `tune holdout`, through the same `nodeFailures` in
`fleetops/src/tune.mjs`) compares each node's share of failed attempts with its share of the GPU-hours. It collected
placements in a `Map` keyed by the job name alone, so when several placement records carry the same job only the last
one read was kept. That is right for a record re-read by a later poll, and wrong for a job on several nodes written as
one record per node:

- the Kubernetes adapter (`fleetops/src/adapters/live.mjs`, `k8sPods`) writes one placement per pod and names the job
  by the pod's `app` label or its owner, so a multi-node training job's pods all share one job name;
- a scheduler export imported as `{ job, node, gpuCount }` rows has one row per job and node (the case open PR #317 fixes in
  `identity.mjs` for `fleetops impact`).

Each such job counted its GPU-hours and its failures on one of its nodes. Reproduction on main
(`fleetops/tests/tune-per-node-records.test.mjs`, synthetic): 20 nodes × 8 GPUs, 8 days of 4-hour two-node jobs, n07
with a different partner each day and failing 40% of its jobs, the rest about 3%. With one placement per node, `tune`
names n01 and n09 (two of n07's partners) and never n07; with one placement listing both nodes' `devices` it names n07.

## Fix

- Keep the newest placement per part of a job: per pod (`namespace/pod`) when there is one, otherwise per job and the
  sorted node(s) it holds GPUs on. This is the key open PR #317 gives `activeWorkloads` in `identity.mjs`. A repeated read of
  the same pod or row still counts once.
- GPU-hours count every part.
- A failed attempt with no `job.node` is blamed on the nodes of its job's parts that overlap the attempt's own
  `[start, end]` (strictly, so a retry that starts when the attempt ends is not blamed), plus `job.nodes`. When no part
  overlaps (a job record without times, or placements outside the window's timing) all of the job's parts are used.

Placements that list `devices` across all nodes of a job give the same results as before (`tune.test.mjs` and
`tune-node-level-placements.test.mjs` are unchanged). No `--json` shape changes.

## Trade-offs and assumptions

- Podless records of the same job on the same node(s) still collapse to the newest, so two attempts of a job on the
  same node count the newer one's hours only, as before. Adding the start time to the key would count both, but would
  also double-count an export that rewrites a row's start; left as it was.
- A job moved to other nodes whose older podless record never got an `end` now counts on both node sets until the
  window ends. Before, only the newer record counted. Exports that close a placement when the job moves are not
  affected.
- The overlap rule changes who is blamed when a failed attempt and a later retry are both in the store: the failed
  attempt's nodes, not the retry's. Before, whichever placement was read last was blamed.
- Not checked on a real multi-node Kubernetes or Slurm export; the tests are synthetic (shapes from `live.mjs` and the
  `{ job, node, gpuCount }` form in `fleetops/src/schema.mjs`).
