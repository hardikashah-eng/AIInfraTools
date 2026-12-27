# Retry-storm savings from the attempts' placements

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`fleetops optimize candidates` turns rca's retry-storm incidents into `retry-cap` candidates (`fromRetryStorms` in
`fleetops/src/optimize.mjs`). The saving is the GPU-hours of the failed attempts beyond `--max-attempts`. Each
attempt's GPU-hours came from the job record alone: `(end - start) × (gpus || devices.length || 1)`, and 0 when the
record had no `start`.

The schema (`fleetops/src/schema.mjs`) makes `start`, `devices` and `gpus` optional on a `job` record ("how a job
ended"); the GPUs a job held are the `placement` record's `devices` or `gpuCount`. Two importers write job records
that the old formula misreads:

- `data import gpu-health` (`gpuHealthResults` in `fleetops/src/adapters/live.mjs`) writes job-ends with no `start`
  and only the failing GPU in `devices`. Every such attempt counted 0 GPU-hours, so a real storm on a placement with
  a start and 4 or 8 GPUs was offered at $0/week.
- `data import sacct` and `data import acme` write `gpus: 0` for CPU jobs. `0 || [].length || 1` counted them as 1 GPU.

`fleetops goodput` (`fleetops/src/goodput.mjs`) already reads an attempt's GPUs from its placement:
`devices.length || gpuCount || gpus || 0`.

Reproduction on main (the new test file's fixtures): 2 jobs × 3 failed one-hour attempts on 4-GPU node-level
placements, job-ends without `start` → "used 0 GPU-hours … avoids 2 attempts, 0 GPU-hours"; 6 CPU attempts with
`gpus: 0` on placements with `gpuCount: 0` → "used 6 GPU-hours".

## Fix

For each attempt, `fromRetryStorms` now finds its placement: the placement with the same job id, else the latest
placement of the same base job (`job#n` → `job`) that started by the attempt's end, else the base job's latest one
(the one the tenant match already used).

- GPUs: the placement's `devices.length || gpuCount || gpus` (goodput's rule), then the job record's `gpus`, then its
  `devices.length`, else 0.
- Start: the job record's `start`; with none, the placement's start, but never before the previous attempt of the
  same job ended, so attempts that share one long-lived placement (gpu-health job-ends for a job name with no `#n`)
  don't each count from the placement's start.
- End: unchanged (`end ?? t`).

## Not changed

`verify` counts a node-level placement with no `gpuCount` as 1 GPU while goodput counts it as 0. The schema says a
node-level placement carries `gpuCount`, so such a record is incomplete, and `fleetops/src/rollout.mjs` also reads it
as 1; which default is right is not clear from the schema or docs, so it is left as is.

## Trade-offs

- Placement first: when a placement and the job record disagree on the GPU count, the placement wins. It is what the
  attempt held, and it matches goodput; a job record's `gpus` is what was requested or what the importer saw.
- 0, not 1, when no source gives a count: a savings estimate should not invent GPUs. With the schema's required
  placement fields this only affects incomplete records.
- Attempts of one job are assumed to run one after another (retries), which is what the clamp to the previous
  attempt's end relies on.
