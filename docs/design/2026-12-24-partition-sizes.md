# gpu-health: a `partitions` entry of 0 or below hung `analyze`

Date: 2026-12-24. Status: fixed. Code: `gpu-health/src/fragmentation.mjs` (`partitionPlan`, `checkPartitions`); tests:
`gpu-health/tests/partition-sizes.test.mjs`.

## Problem

`partitions` in the gpu-health config is the list of GPU fractions a small workload can be given
(`gpu-health/docs/CONFIG.md`, "Prices and partitions"; default `[0.125, 0.25, 0.5, 1]` in `src/config.mjs`). A user
sets it with `--config F`, which is deep-merged over the defaults, so the list reaches `analyze` exactly as written.

`partitionPlan` packs the right-sized fractional jobs onto GPUs and then fills each GPU's unused part with the largest
sizes that fit:

```js
for (const s of sizes.filter(s => s < 1).sort(...)) while (left + 1e-9 >= s) { ...; left -= s; }
```

With `s = 0`, `left` never goes down; with `s < 0` it goes up. The loop never ends. Reproduced on main (c866c75):
`gpu-health demo --now 1766500000`, then `gpu-health analyze` over the demo's data with `--config` holding
`{"partitions": [0, 0.25, 0.5, 1]}` or `[-0.25, 0.25, 0.5, 1]`: no output, killed by `timeout 10` (exit 124). The
string `"0"` hangs the same way, since `<` and `>=` coerce it. The hang needs at least one job right-sized onto a
partition (the demo has two on H200), so the same config could pass on one day's data and hang on the next. `watch` and
fleetops' `agent` and `optimize` reach the same function through `analyze`.

## Fix

`partitionPlan` calls `checkPartitions(sizes)` first, before anything is packed. It throws when the list is not an
array, or when any entry is not a number (or numeric string) above 0, naming each bad entry by position:
`config partitions must be GPU fractions above 0, such as [0.125, 0.25, 0.5, 1]; entry 1 is 0`. The CLI already turns
a thrown error into `error: …` on stderr (`{"error": …}` with `--json`) and exit 1. `analyze` calls `partitionPlan` on
every run, so a bad list fails every run, whether or not a job needs a partition that day.

Valid lists behave as before, numeric strings such as `"0.25"` included (they worked through coercion and still do).

## Trade-offs and assumptions

- **Checked in `partitionPlan`, not in `loadConfig`.** `loadConfig` is shared with fleetops (`tune`, `power`,
  `optimize`, `rollout`, `live`, `agent`), most of which never read `partitions`; failing those commands over a key they
  don't use would be a wider change than the bug. The check sits next to the loop it protects. `analyze`'s right-sizing
  (`roundUpTo` in `src/savings.mjs`) reads the list earlier but cannot loop, so it needs no check of its own.
- **Exit 1, not the usage exit 2.** The bad value is in a config file, not a flag, and other config errors in
  gpu-health (`executors.mjs`, `maintenance.mjs`) are plain errors with exit 1.
- **Tiny positive sizes are not refused.** A size such as `1e-9` ends but fills a GPU with about a billion free slices.
  No source gives a smallest partition size to set a floor from, so that is left as is.
- **Entries of 1 or more are not checked further.** They are never used in the fill step; what `roundUpTo` does with
  sizes above 1 is unchanged.
- **No `--json` shape change.** A refused config returns the existing `{"error": …}` object.
