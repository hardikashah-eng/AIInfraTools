# gpu-health: unknown peak memory is not 0 GB

Date: 2026-12-22. Status: draft PR. Bug fix; no backlog item.

## Problem

`analyzeJobs` (`gpu-health/src/efficiency.mjs`) folds its GPUs' stats into one job record. Peak memory was
`Math.max(...gpus.map(g => g.st.memPeakGB ?? 0))`: a GPU with no memory reading counted as 0 GB. When no GPU of the
job reported memory use (samples with `memTotalGB` but no `memUsedGB` or `frameworkPeakGB`, as from a dcgm-exporter
collector list without `DCGM_FI_DEV_FB_USED`), the job's peak became 0 instead of unknown.

`rightSize` (`gpu-health/src/savings.mjs`) already handles unknown memory: `memFrac` is 1 (assume the whole GPU) when
`memPeakGB` is `null`. With 0 it took `memFrac` = 0 and sized the job on compute alone. Reproduction on `main`: two
H100s at 5% effective use, `memTotalGB: 80`, no usage, 24 h window. Result: `peak memory 0.0 of 80 GB per GPU
(driver-reported; an upper bound). Fits a 0.125 GPU partition`. That is a recommendation with no memory evidence,
and the job may not fit in the slice's memory.

## Fix

Take the maximum over the GPUs that reported a peak, and `null` when none did. One GPU already returned `null` in
that case (`gpuStats`), so the job record now agrees with it. With `null`, `rightSize` keeps the whole GPU, and the
report shows `– / 80 GB`.

## Trade-offs

- **Fewer savings shown on fleets without memory telemetry.** That's on purpose: a shrink needs evidence that the job fits.
  Compute alone isn't that evidence.
- **Partial data:** when some GPUs report and some don't, the job peak is the largest reported one, as before. A
  GPU without a reading may have used more. Treating the whole job as unknown would be safer but would hide savings
  on fleets with one bad exporter. Left as is.
- **`--json`:** `memPeakGB` can be `null` in `jobUsage` and `recommendations`. The schema is generated from the demo,
  which always has memory data, so it still says `number` and `node scripts/schemas.mjs` passes. A consumer that
  validates real output against the schema would need `["number", "null"]`. Not changed here, because
  `schemas.mjs --update` would not produce it.
- `memSource` still comes from the first GPU when the GPUs disagree. Not changed.

## Tests

`gpu-health/tests/mem-unknown.test.mjs`: no usage gives `null` and source `none`. Unknown memory gives `memFrac` 1,
the full target and no recommendation. One GPU reporting 4 GB still gives a partition recommendation that cites 4.0 GB.
The first two fail on `main`.
