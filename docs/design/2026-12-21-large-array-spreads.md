# Large inputs no longer overflow the stack

Date: 2026-12-21. Status: draft PR.

## Problem

`Math.max(...a)`, `Math.min(...a)` and `out.push(...a)` pass every element of `a` as a separate argument. V8 puts
arguments on the stack, so past a size set by the stack limit the call throws `RangeError: Maximum call stack size
exceeded`. Measured on Node 22.24.0 with the default stack: 125,000 elements pass, 130,000 throw.

That size is reached by ordinary data. One GPU scraped every 15 s gives 5,760 samples a day, so 8 GPUs pass 125,000
in under 3 days; gpu-health's analysis window defaults to 7 days (`windowDays = 7` in `gpu-health/src/analyze.mjs`)
and the admission gate looks back 3 days (`lookbackS` in `fleetops/src/admission.mjs`). Places that spread a whole
input:

| Where | What it spread | Seen by |
| --- | --- | --- |
| `gpu-health/tools/gpu-health.mjs` | every sample read from `--samples`, `--prom`, `--cloud-monitoring` | `gpu-health analyze` |
| `gpu-health/src/analyze.mjs` | every sample's time, when `now` is not given | `analyze`, fleetops `optimize` |
| `gpu-health/src/efficiency.mjs` | a job's framework memory samples on one GPU | long training jobs |
| `fleetops/src/memstore.mjs` | every record of a kind, for `summary()` | `/api/summary`, Infrascry and Studio pages |
| `fleetops/src/api.mjs` | the values in one `/api/series` bucket, for `agg=max|min` | a wide `step` |
| `fleetops/src/optimize.mjs` | every device sample's time, and a tenant's job times | `fleetops optimize` |
| `fleetops/src/ingest.mjs` | one accepted batch (the queue holds up to 200,000) | bulk posts to `fleetops serve` |
| `fleetops/src/adapters/rcaeval.mjs` | a case's records, and their times | RCAEval cases with many metric columns |
| `gpu-ledger/src/ledger.mjs` | every record's start | a year of a busy cluster's pods |
| `harness-ledger/tools/harness-ledger.mjs` | one file's calls and requests | `import`/`report` of a large export (the throw was caught, so the file was reported as "not recognised") |
| `harness-ledger/src/mooncake.mjs` | every request's time | `mooncake --requests` |

## Change

Each spot takes the largest or smallest value with a loop of pairwise `Math.max`/`Math.min`, and appends with a loop
or `concat`. Pairwise `Math.max(m, v)` from `-Infinity` gives exactly what the spread gave: `-Infinity` for none,
`NaN` if any value is `NaN`, and the same coercion of `null`, strings and `undefined` (a test checks these against
the spread). fleetops gets `maxOf` and `minOf` in `src/stats.mjs`, its shared helpers; the other tools don't share
code (CONTRIBUTING.md), so they use a one-line `reduce` where they need it. `memstore.mjs` is bundled into the
Infrascry and Studio pages, so both are rebuilt.

## Tests

`tests/large-inputs.test.mjs` in fleetops, gpu-health, gpu-ledger and harness-ledger build 150,000 or 200,000 items
in the test and fail with the stack error on `main`. Each runs in about 1 to 3 seconds.

## Not changed

- `fleetops/src/admission.mjs` (`hot`, `memHot` in the burn-in check) spreads every loaded device sample too. Open PR
  #257 rewrites the line next to it, so changing it here would conflict; it is the first follow-up once #257 merges.
- Spreads over small sets (GPUs on a node, pools, buckets per hour, a tool's columns) are left as they are.
- The browser tools' inline scripts (`fleetops/src/query/page.mjs`, `fleetops/src/live.mjs`) use
  `Math.max.apply(null, v)` over chart points, which has the same limit; they are left for a separate change, with a
  browser test. FleetScope's TraceLab reader spreads one call's timing events only.
