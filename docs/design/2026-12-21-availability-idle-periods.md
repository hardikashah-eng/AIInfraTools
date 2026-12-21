# `fleetops availability`: idle periods are not bad periods

Date: 2026-12-21. Status: draft PR.

## Problem

`fleetops availability --by day|hour` splits each gateway model's requests into periods and lists the worst ones
(`worst`) under the model. A period's availability is `1 - failed / requests`. When every record in a period counted
no requests, that is `0 / 0`: `round()` turns the `NaN` into `null`, and the filter `x.availability < target` is then
`null < 0.995`, which JavaScript evaluates as `0 < 0.995`, true. So idle periods were "worse than the SLO": they filled
`worst` (sorted by failures, after the real bad hours) and the CLI printed `– 0 of 0 failed (burn null×)` under
models that met their SLO.

Which inputs produce such periods: none of the shipped importers (SwissAI and GenTD26 write a record only for a
window with requests; the LiteLLM remote-write stream leaves `failRate` out of a window with none, so the record is
skipped as uncountable). They come from records that another tool writes into the `gateway` kind, through `data import custom`
(a mapping file over that tool's JSON, CSV or Prometheus text) or straight into the store: an idle hour as
`{ rate: 0, failRate: 0 }` or `{ requests: 0, failed: 0 }`. Both are valid gateway records and both are a true statement that nothing was asked.

A second, smaller case: a model whose records all counted zero requests, with `--min-requests 0`, was judged with
availability `NaN` and shown as `BREACHED –`.

## Change

- A period with zero requests is kept in `periods`, marked `idle: true`, with `availability: null`,
  `burnRate: null` and `budgetSpent: 0` (it spent none), and is never in `worst`.
- A model with zero requests in the range is low volume, whatever `minRequests` is.

## Alternatives considered

- Drop idle periods from `periods`. That would make a period with records but no requests look the same as a period
  with no records at all; keeping it with `idle: true` says that the source reported, and reported nothing.
- Give idle periods `availability: 1` and `burnRate: 0`. Burn rate is the error ratio over the budget ratio, and with
  no requests there is no error ratio; 100% would also pull a reader's eye to a period that served nobody.

## Checked

- `fleetops/tests/swissai.test.mjs`: 12 busy and 12 idle hours, as rate-only and as count records; only the failing
  hour is in `worst`, idle periods carry the fields above, an all-idle model is low volume with `minRequests: 0`, and
  the CLI line shows only the failing hour. The test fails on main.
- `availability` has no `--json` schema in `schemas/commands.mjs`, so no schema changes; the new `idle` key is added
  only to idle periods.
