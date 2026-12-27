# gpu-health: right-sizing onto the smallest partition that holds the need

Date: 2026-12-24. Status: fixed. Code: `gpu-health/src/savings.mjs` (`roundUpTo`, `rightSize`); tests:
`gpu-health/tests/partition-fit.test.mjs`.

## Problem

`rightSize` sizes a job at `max(memory need, compute need) × headroom` per GPU, times its GPUs. When that total is one
GPU or less (and the job is not memory-bound) it rounds the total up to a size in the config's `partitions` list
(`gpu-health/docs/CONFIG.md`, "Prices and partitions"; default `[0.125, 0.25, 0.5, 1]` in `src/config.mjs`):

```js
export const roundUpTo = (x, sizes) => sizes.find(s => s >= x - 1e-9) ?? sizes[sizes.length - 1];
```

That is right only for a list sorted smallest first that ends at 1 or more. The docs ask for "the shapes your
partitioning actually offers", so a list of the partition shapes alone is a natural config, and nothing asks for an
order. Reproduced on main (8b39c52) with `gpu-health demo --now 1765000000`, then `gpu-health analyze` over the demo's
data with `--config`:

- `[0.125, 0.25, 0.5]` (no 1): `embed-svc`, 4 inference GPUs at 14% p95 effective use, needs 4 × 0.14 × 1.2 ≈ 0.67 of
  one GPU. No entry holds 0.67, so the fallback, the last entry, gave 0.5: "Fits a 0.5 GPU partition: move it there and
  free 3.50 GPU(s)", $2,352/week, and the partition plan packed it into half a GPU (`0.5:embed-svc + 0.25:rerank-svc +
  0.25:free`). A `repartition` action that follows it puts the job's peak on less GPU than the peak needs. The default
  list gives "1 GPU(s) cover the observed peak", $2,016/week.
- `[1, 0.5, 0.25, 0.125]` (largest first): every sub-GPU need matched 1 first, so `rerank-svc` (0.18 of a GPU) got no
  partition, the plan was empty and $504/week of savings went unshown.
- `[0.25, 0.5, 2]`: `embed-svc` got a target of 2 GPUs, "2 GPU(s) cover the observed peak", for a need of 0.67.
- `"partitions": "0.25"`: `TypeError: sizes.find is not a function`. `partitionPlan` has a clear message for this
  (`checkPartitions`), but `recommend` runs first.

## Fix

`roundUpTo` returns the smallest entry, read as a number, that holds the need, or `undefined` when none does.
`rightSize` takes that entry when it is below 1 and the whole GPU otherwise: a whole GPU is always there to give, and
it is what the default list gives for the same need. `rightSize` calls `checkPartitions` (from `fragmentation.mjs`,
unchanged) before reading the list, so a bad list gets the same error from either place.

The default list sizes every job exactly as before: it is sorted and ends at 1, so the smallest entry that holds the
need is the first, and the fallback never ran.

## Trade-offs and assumptions

- A need between the largest listed partition and 1 goes to a whole GPU, never to the largest partition. That can
  show less saving than before for such a list; the saving before was not one the job could take.
- Entries above 1 are never a sub-GPU target. A job that needs more than one GPU is sized in whole GPUs by the
  branches above and below, as before.
- Numeric-string entries (which `checkPartitions` accepts) now give a number target, so the plan and the JSON carry
  `0.25`, not `"0.25"`.
- `partitionPlan`'s fill step already sorts its sizes, so it needed no change; `fragmentation.mjs` is untouched.
- No `--json` shape change; only values for configs other than a sorted list ending at 1.
