# gpu-ledger: a report window with no GPU time

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`reportText()` in `gpu-ledger/src/export.mjs` and `html()` in `gpu-ledger/src/html.mjs` divide by the window's
allocated GPU-seconds (`L.totals.alloc`) for the useful, idle and lost shares. When no usage record overlaps the
window, `alloc` is 0 and every share is 0/0.

Reproduction on `main` (c866c75), with an empty usage file:

```
$ gpu-ledger report --usage empty.jsonl --from 2026-11-01 --to 2026-11-02 --now 2026-11-03
  allocated 0.0 GPU-h, $0.0
  useful NaN% · idle NaN% · lost to failures NaN% → $0.0 not buying work
  coverage: org known for 0%, person for 0%, utilization measured for 0%, priced 0% of GPU-hours
    without utilization, idle time can't be seen: everything not lost counts as useful (an upper bound)
```

`--format md` prints the same; `--format html` shows `NaN%` in the Useful tile. `--json` has no NaN: `ledger()` already
writes `efficiency: null` and divides coverage by `alloc || 1`, so coverage reads 0 there.

The same happens with records outside the window (`--from`/`--to` before or after them), and with a capacity file and
no usage: that report is the one where the unallocated lines are the whole answer.

`classify()` in `core.mjs` drops a record with no GPUs or no overlap, so a group (and a row of the per-group table) always
has `alloc > 0`; only the totals can be 0.

## Design

- `reportText()`: when `!(t.alloc > 0)`, print one line, `no GPU time allocated in this window: no usage record
  overlaps it, so there is nothing to split into useful, idle and lost`, in place of the allocated and useful lines; skip
  the coverage lines and their caveats (all 0% of nothing) and the empty per-group table. Unallocated capacity, budgets
  and savings print as before; the budget and savings part moves into a `tail()` helper that both paths call.
- `html()`: the Useful tile shows `–` with the same sentence; the coverage paragraph says no GPU-hours were allocated.
- `--json` is unchanged, so no schema update.
- `focusRows()`: the unallocated-capacity row rounds `ContractedUnitPrice` and `ListUnitPrice` with `r3`, as the usage
  rows already do. With the demo price card an on-prem H100's amortized rate is 1.1703972602739725 $/GPU-h: the usage
  rows wrote 1.17 and the unallocated row the raw value, so a group-by on unit price split one rate into two.

## Alternatives

- Make the shares `null` in `ledger()` so `pct()` prints `–`: a report of `useful – · idle – · lost –` says no more than
  NaN does, and `ledger.mjs` is under three open PRs (#371, #372, #373).
- Change `coverage` in `--json` to `null` when nothing is allocated: more correct than 0, but a `--json` contract change
  for a separate PR.

## Trade-offs and assumptions

- The empty-window sentence says "no usage record overlaps it". That is the only way to reach `alloc = 0`, since
  `classify()` drops records with `gpus <= 0`.
- Rounding the unit price to 3 decimals changes the unallocated row's CSV value; costs are unchanged (computed from the
  unrounded rate, as for usage rows).

## Not fixed here (follow-ups)

- **The unallocated FOCUS row's billing period.** It is `month(L.from)` while its charge period runs `L.from` → `L.to`,
  so a window crossing a month end (2026-10-31 → 2026-11-02) gives a charge period that ends after its billing period
  (2026-10-01 → 2026-11-01). FOCUS expects a charge to fall inside the billing period it is billed in (from memory of the
  FOCUS spec, not re-checked against its text). A fix splits the row per month or per day, which needs unallocated
  capacity per period: logic that lives in `ledger()` and that #371 is changing. Left for after #371.
- **An empty usage file with no `--from`/`--to`** stops with `error: Invalid time value`: `ledger()` derives the window
  from the records, gets `from = Infinity`, `to = -Infinity`, and the report fails on the date. It needs a plain error
  ("no usage records, give --from and --to") in `ledger()` or `tools/ledger.mjs`, both under open PRs (#371–#374).
