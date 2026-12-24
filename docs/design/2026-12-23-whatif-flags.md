# fleetops whatif: a `--gpus`, `--gpu-hour` or `--window` it can't read is exit 2, not a wrong answer

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

`fleetops whatif SCOPE --speedup …` predicts what an optimization saves and turns it into GPU-hours and dollars a
month: GPUs × 730 h × saving, times `--gpu-hour` for dollars (`fleetops/src/whatif.mjs`, `whatif()`). The GPUs come
from the job's or pool's live placements, or from `--gpus`. `fleetops/tools/cmd/whatif.mjs` read the three numeric
flags with no check:

```js
const windowS = o.window && o.window !== true ? dur(o.window) : undefined;
… gpuHour: o['gpu-hour'] ? +o['gpu-hour'] : undefined, gpus: o.gpus ? +o.gpus : undefined
```

So, on main (all exit 0; numbers from a 60-step store where a 1.25× compute speedup saves 14%):

- `--gpus abc` is `NaN`. `whatif()` takes `gpus ?? m.gpus`, and `NaN` is not nullish, so the GPUs the placements show
  are dropped; `NaN` is falsy, so there is no impact and the CLI prints "GPUs unknown (no placements for it): add
  --gpus N for GPU-hours", which is wrong on both counts.
- A bare `--gpu-hour` is `+true` = 1: `--gpus 64 --gpu-hour` printed "6,540.8 GPU-hours a month freed, $6,541 a
  month", a price nobody gave.
- `--gpus -8` printed "on -8 GPU(s): -817.6 GPU-hours a month freed"; `--gpu-hour -2` printed "$-13,082 a month".
  `--gpus 0` and `--gpu-hour 0` fell back to "GPUs unknown" and "add --gpu-hour for dollars".
- `--window abc`, `--window 6h30m` or a bare `--window` measured the default 6 h without a word.
- With `--record`, the prediction was stored even when a flag was unreadable.

## Change

`whatifFlagError(o, { verifying })` in `fleetops/tools/cmd/whatif.mjs` checks the flags before anything is measured
or recorded, and `whatifCmd` throws main's `usageError` (`fleetops/tools/cmd/common.mjs`, exit 2) with
`fleetops whatif: --flag takes … (got "…")`. `fleetops.mjs` already prints it as `error: …` on stderr, or
`{"error": …}` on stdout with `--json`.

- `--gpus`: a whole number above 0 (`/^\d+$/`). Placements count whole devices (`gpusOf`), so a fraction has no
  meaning here.
- `--gpu-hour`: a decimal price above 0 (`/^\d+(?:\.\d+)?$/`), the same rule as `optimize candidates --price` (#337).
- `--window`: fleetops' shared `dur` (seconds, `s`, `m`, `h`, `d`), above 0. `whatif verify` checks `--window` only,
  since it never reads `--gpus` or `--gpu-hour`.

Usable values read as before: `--gpus 64 --gpu-hour 2.5` still prints $16,352 a month (the figure in
`fleetops/tests/whatif.test.mjs`).

## Trade-offs and assumptions

- `--gpu-hour 0` and `--gpus 0` are now errors rather than "no dollars" / "GPUs unknown". Leaving the flag out gives
  those answers; a zero is more likely a typo than a request.
- `--gpu-hour '$2.50'` is refused; the docs and help show `2.50`. Accepting a leading `$` would be easy but would be a
  second format to document.
- `--window 6h30m` is refused, as in `rollout plan --bake` (#337); `dur` takes one unit.
- `--to`, `--at` and `--now` (fleetops' shared `time()`) still fall back to "now" for a value they can't read. That is
  shared by every fleetops command and is left for its own change.
- No `--json` shape change; the error object is the one every fleetops usage error already uses.

## Tests

`fleetops/tests/whatif-flags.test.mjs` (new; 2 of its 3 tests fail on main): the flag checks one by one; the CLI
exit 2 with empty stdout, the `--json` error and nothing recorded under `--record`; usable values unchanged.
