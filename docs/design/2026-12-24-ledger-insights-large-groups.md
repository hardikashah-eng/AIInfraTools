# `gpu-ledger insights` over a group of more than 125,000 rows

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`Math.max(...a)` and `Math.min(...a)` pass every element of `a` as a separate argument, and on Node 22 (V8) a spread
past about 125,000 elements throws `RangeError: Maximum call stack size exceeded` (measured on Node 22.24.0:
`Math.max(...new Array(n).fill(1))` passes at 125,000 and throws at 130,000, as
`docs/design/2026-12-22-power-large-series.md` also found). 0.8.0 moved
`gpu-ledger/src/ledger.mjs` (the window's first start and last end) to loops, but `gpu-ledger/src/insights.mjs` kept six
spreads over one group's usage rows:

- 4 (`gpu-type`): the group's peak memory and its largest GPU count, over every measured allocation of one
  user, job name and GPU type;
- 5 (`share-gpu`): the largest memory and SM activity over a user's light single-GPU allocations of one use case;
- 6b (`serving-scale`): the smallest replica (GPUs) over every row of one served model, and the largest GPU count in
  an hour;
- 6c (`serving-sizing`): the busiest hour's output tokens, over the model's hours.

A group past 125,000 rows is ordinary usage: a Slurm job array or a batch pipeline that submits each shard as its own
job (150,000 ten-minute embedding tasks in a month is about 35 running at once), or a year of OpenCost hourly
allocations for one model served by 15 replicas (15 × 8,760 = 131,400 rows). On such usage `gpu-ledger insights` and
`gpu-ledger report` (which computes the insights for every format) stopped with `error: Maximum call stack size
exceeded`, exit 1, nothing printed. The same file at 100,000 tasks reports normally.

Reproduction on main (Node 22.x): 150,000 one-GPU H100 records from one user, name `embed-batch`, each with
`util.memPeak` and `util.sm` → `gpu-ledger insights --usage u.jsonl --config ledger.json` exits 1 with the RangeError at
`insights.mjs:67` (section 4).

## Fix

Two local helpers in `insights()`, `maxOf(rows, f)` and `minOf(rows, f)`, fold with `Math.max(m, f(x))` /
`Math.min(m, f(x))` from `-Infinity` / `Infinity`. That is exactly what the spread computed: the same coercion, `NaN`
when any value is `NaN`, and `-Infinity` / `Infinity` for an empty list (every group here has at least one row, so that
case does not arise). The six spreads use them; nothing else changes.

gpu-ledger does not import `fleetops/src/stats.mjs` (its `maxOf` takes an array of numbers, and gpu-ledger is copied
into its skill on its own), so the helpers stay local to the file.

## Checked

- `gpu-ledger/tests/insights-large-groups.test.mjs` (new): the CLI over a 150,000-task job array gives the
  `gpu-type` (L40S, peak memory 26%) and `share-gpu` (150,000 allocations, 3 per GPU) insights; `insights()` over
  131,400 hourly serving rows gives `serving-scale`. Both fail on main with the RangeError and pass with the fix.
- `gpu-ledger report --json` on the demo org and on a 100,000-task file is byte-identical before and after.

## Not changed

`gpu-ledger/src/adapters.mjs` spreads a pod's terminated containers (a handful) and stays as it is.
