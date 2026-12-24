# gpu-health: a scale-in keeps whole replicas

Date: 2026-12-24. Status: draft PR. Bug fix; no backlog item.

## Problem

`recommend` (`gpu-health/src/savings.mjs`) sizes a job in GPUs: `rightSize` gives `target`, the GPUs that cover the
p95 effective use or peak memory with the configured headroom (`efficiency.headroom`, 1.2 by default). For an
inference job it then proposes a `scale-in` action with `replicas: Math.round(target / gpusPerReplica)`, and the default
executor runs `kubectl scale deployment JOB --replicas={replicas}` (`gpu-health/src/config.mjs`). The GPUs freed and the
weekly savings were `G − target`.

A deployment can only hold whole replicas, so whenever `target` is not a multiple of `gpusPerReplica` the action and
the numbers disagree:

- Rounding down scales in below the peak. Reproduction on `main`: 8 H200s in two 4-GPU replicas, framework peak 63.5 of
  141 GB, 20% effective use, 7 days. `rightSize` needs 0.54 GPU per GPU → 4.3 → 5 GPUs. The action proposed
  `--replicas=1` (4 GPUs), the text said "5 GPU(s) cover the observed peak with 20% headroom", and the report counted
  3.0 GPUs freed and $2,016/week. Approved, the service would run on 4 GPUs against a 4.3-GPU peak with headroom.
- Rounding up overstates savings. 12 GPUs in three 4-GPU replicas needing 7: `--replicas=2` (8 GPUs), but 5 GPUs and
  their dollars counted as freed instead of 4.

## Fix

For an inference job with a target of at least one GPU, round the target up to a whole replica:
`replicas = ceil(target / gpusPerReplica)` and `target = replicas × gpusPerReplica` (also `rightSize.shape`). The
existing checks then run on that target: when it is the whole job, nothing is recommended; otherwise the freed GPUs,
weekly savings, lever text (`fewer-gpus → 8 GPU`) and the `replicas` the action carries all describe the same thing.
With more than one GPU per replica the text names the replicas: `2 replica(s) of 4 GPUs (8 GPUs) cover the observed
peak`.

`gpusPerReplica` missing means 1, as before, so one-GPU services, training, batch and interactive jobs, and partition
recommendations (target under one GPU) are unchanged. The `1e-9` slack in the ceiling matches `roundUpTo` in the same
file, so a target that is a float hair above a multiple doesn't add a replica.

## Trade-offs and assumptions

- **Fewer savings shown for services with large replicas.** On purpose: a saving the deployment can't take is not a
  saving. An operator who can change `gpusPerReplica` (tensor parallel size) is not offered that here.
- **Assumes the job's GPUs are whole replicas of `gpusPerReplica`.** A job listed with 6 GPUs and 4 per replica is
  taken at face value: the target rounds up to 4 (2 GPUs freed) or to 8, more than the job's 6 (no recommendation).
- **Rounding is up, never to the nearest.** The headroom is already in `target`; dropping a replica would eat it.
- `actions.mjs` still counts replicas with `Math.round(G / gpusPerReplica)` for the drain message ("N other replica(s)
  take the load"). That rounds the job's own size, not a target, and is exact for whole replicas. Not changed.
- **`--json`:** same fields and types; only values change (`rightSize.target`, `rightSize.shape`, `gpusFreed`,
  `weekly`, `replicas`, and whether a recommendation appears). The demo fleet's services are one GPU per replica or
  memory-bound, so its output and the schemas are unchanged.

## Tests

`gpu-health/tests/scale-in-replicas.test.mjs`: 12 GPUs at 4 per replica needing 7 give 2 replicas, target 8, 4 GPUs
freed and their weekly dollars; 8 GPUs needing 5 give no recommendation; one-GPU replicas are unchanged; and
`gpu-health analyze` end to end on 7 days of generated samples for the 8-GPU service proposes no scale-in. All but the
one-GPU case fail on `main`.
