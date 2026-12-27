# gpu-ledger: days and months for work still running

Date: 2026-12-21. Status: draft PR (bug fix).

## Problem

A usage record whose `end` is null is still running: a Slurm job in `RUNNING` state, or a Kubernetes pod in `Running`
or `Pending` without vLLM counters (see `src/adapters.mjs`). `classify()` takes such a record to end at
`min(to, now)`, where `to` is the end of the window it is asked about, and spreads the record's output tokens and
long-idle GPU-seconds over `start → end` by the share `frac = (e − s) / (end − start)`.

That is right for the ledger's own window. But `groupBy(L, keys, 'day' | 'week' | 'month')` and `focusRows(L)` call
`classify()` once per period with `to` set to the period's end. For a running record the "end" then moved with each
period: day 1 measured the span up to the end of day 1 and gave that day all of the tokens so far, day 2 half, day 3 a
third. Three days of a deployment with 3e9 output tokens summed to 5.5e9 in `showback --period day`, and the FOCUS rows'
`x_OutputTokens` and the per-period `idleLong` over-counted the same way. GPU-hours, cost, idle and lost were correct,
because they don't use `frac`; so were the ledger's totals.

## Goal

Every period split of a record adds up to the record's totals, whether or not it has ended.

## Design

- `classify()` takes `until` (default `to`): where a record still running is taken to end. The window being counted
  stays `[from, to]`; only the record's own span uses `until`.
- `ledger()` returns the `now` it used, and the two period loops (`groupBy` with a period, `focusRows`) pass
  `until: L.to, now: L.now ?? L.to`, so a running record has the same span in every period as in the ledger.
- `docs/METHOD.md` says how tokens and long idle are spread, and where a running record is taken to end.

## Alternatives

- Copy each running record with `end` filled in before the period loops: touches the record the rows carry (their
  keys and status come from it) and hides the rule in two callers.
- Store the effective end on each row: a new field on every row, for the one case.

## Testing

`gpu-ledger/tests/ledger.test.mjs`, "a record still running splits into days and months that add up to its totals":
one running deployment over three days. Each day gets a third of its tokens and long-idle time, the FOCUS rows and the
showback CSV give 1e9 tokens a day, and a window that ends before `now` still adds up. It fails on `main`
(`3000000000 ≈ 1000000000`).

## Risks

- Anyone calling `classify()` directly with a period's `to` and no `until` keeps the old behaviour. Inside the
  repository only the two period loops do this, and both are changed.
- `L.now` is a new field on the ledger object. The CLI's `--json` output lists its fields by name and doesn't include
  it, so the output schema is unchanged.

## Trade-offs and assumptions

- Tokens and long idle stay spread evenly over the record's span, as before. Real traffic is not even: hourly vLLM
  records (one record per pod and hour) are the way to see that, and they are not affected (their `end` is set).
- A record still running is taken to run to the ledger's end, `min(to, now)`, as the ledger already did.

## Follow-ups

- The CLI doesn't pass `now`, so with no `--to` a running record is cut at the latest start or end among the other
  records (and dropped when it started last). `tools/ledger.mjs` could pass the current time, or the time the usage was
  collected. Left out here: it changes what every report covers.
- The period label is the date of the period's first second inside the window, so a weekly report that starts on a
  Wednesday labels its first week with that Wednesday, not the Monday.
