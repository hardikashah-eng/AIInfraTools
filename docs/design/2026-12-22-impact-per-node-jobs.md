# `fleetops impact` on a job written as one placement per node

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

The fleetops schema allows a placement as `{ job, …, devices: [{ node, gpu }] }` or as `gpuCount + node`
(`fleetops/src/schema.mjs`). A scheduler export with one row per job and node (a Slurm `sacct`-style CSV brought in
with `fleetops data import custom`) gives a multi-node job one placement per node, with no `pod`.

`activeWorkloads()` in `fleetops/src/identity.mjs`, which `fleetops impact` uses for "who runs here", kept the newest
running placement per `namespace/(pod || job)`. Without a pod every one of the job's per-node records had the same
key, so only the newest node survived. On main, a two-node training job with records on node-a and node-b (node-b's
one second newer) and a hard Xid 79 log on node-a:

- `fleetops impact node-a` listed no workloads and answered `quarantine`: "nothing runs on node-a: quarantine it now
  through gpu-health's approvals; no workload moves". The right answer is `checkpoint-requeue` for the job.
- `fleetops impact job:pretrain` resolved to node-b alone.

Kubernetes pods (one record per pod), DRA placements (devices per pod) and the Philly adapter (one record per attempt,
its devices across machines) were not affected.

## Fix

- The key for a placement with no pod is now the job and its nodes: the nodes of its devices (as resolved by
  `deviceKeys`, so devices given only by UUID count) or, with no devices, its `node`. Pods keep their key.
  Re-reports of the same job on the same node (or the same device nodes) still collapse to the newest.
- A DCGM sample's job label joins the workload of that job on the sample's own node first, so the second node's GPU
  is not added to the first node's record.
- The checkpoint-requeue action names each job once, now that a job can be several workloads.

`identity.mjs` is bundled into `fleetops/dist/infrascry/index.html` and `fleetops/dist/studio/index.html`; both are
rebuilt (the query layer does not call `activeWorkloads`, so their behaviour does not change). The `fleetops` and
`fleet-query` skills carry copies of `identity.mjs` and `impact.mjs`, rebuilt with `scripts/build-skills.mjs`.

## Tests

`fleetops/tests/impact-per-node-jobs.test.mjs` (new): node-a's impact names the job and answers checkpoint-requeue;
`job:pretrain` covers both nodes; DCGM labels join the record on their own node and the action names the job once;
re-reports of a pod, and of a podless job on one node, still collapse to the newest. The first three fail on main;
the fourth guards the dedup that stays.

## Trade-offs and assumptions

- A podless job that moved from node-a to node-b without an `end` on its node-a record is now on both nodes at `at`.
  Before, the newer record hid the older. The data says the node-a record is still running, and `fleetops rollout`'s exposure
  and `goodput`'s attempts already count every such record, so impact now agrees with them; an importer that knows a
  job moved should close the old record. (`fleetops tune`'s node failures keep one placement per job name; not
  changed here.)
- A podless job whose device list changes between reports (elastic training growing from one node to two) is two
  workloads until the smaller record ends. Same reasoning as above.
- In the pool view, a podless serving job on two nodes now counts as two replicas (one per node), not one.
- `impact job:NAME` on a node-level job still does not count a log that names a GPU index as evidence, because the
  job's GPUs are not known (a separate, pre-existing gap: see the PR).
