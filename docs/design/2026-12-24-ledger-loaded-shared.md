# gpu-ledger: `loadedCost` spreads shared records once

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`docs/METHOD.md` (gpu-ledger, Attribution step 4): `shared` marks platform services; "they appear as their own rows
and can be spread over everyone else (`loadedCost`)". `loaded(L, groups)` in `gpu-ledger/src/ledger.mjs` took the
shared pool as the cost of every `shared` record plus unallocated capacity, and the base to spread it over as
`groups.filter(g => !g.key.shared)`. A group's `key` is built by `groupBy` from the `--by` fields only, so `g.key.shared`
is always undefined: no group was filtered, and a shared record's cost stayed in its own group's `loadedCost` while
also being spread over every group, itself included. The loaded total was therefore
`totals.cost + shared + unallocated` instead of `totals.cost + unallocated`.

Reproduced on main with the CLI (`gpu-ledger demo --out DIR`, then `gpu-ledger report --usage DIR/usage.jsonl
--config DIR/ledger.json --by org --json`, exit 0):

| | main | fixed |
| --- | --- | --- |
| Σ groups' `loadedCost` | $44,173.05 | $44,104.73 |
| `totals.cost` + Σ `unallocated[].cost` | $44,104.73 | $44,104.73 |
| `(unattributed)` org (the demo's shared `monitoring` canary) | $118.53 | $0.00 |
| `research` | $25,406.06 | $25,435.01 |
| `product` | $18,648.46 | $18,669.72 |

The overshoot is exactly the shared records' cost ($68.32 here). On a cluster whose platform services are a large
share of the bill the error grows with them, and the shared group's own figure is wrong in kind (it should be spread
away, not grow).

## Fix

`loaded()` groups the shared records alone with the same `--by` fields (and the same period, a new optional third
argument that defaults to none, as the one caller uses) and subtracts each group's shared part from its cost. That
direct cost is what the pool is spread over, and what each group keeps. The pool is unchanged. Result: a group of
only shared records loads $0, a mixed group keeps its direct part plus its share, and the loaded total equals the bill
plus unallocated capacity.

## Trade-offs and assumptions

- Matching is by the group's `[period, key]`, built by the same `groupBy`, so the two groupings agree on `–` for a
  missing field and on label keys. Groups made with a period but passed without it find no shared part and keep the
  old behaviour for that part; the only caller (`report --json`) uses no period.
- When every group is shared, the direct base is 0 and nothing can be spread: each group loads $0, as before when
  the base was 0 (the `|| 1` guard stays).
- Unallocated capacity is spread as before, in proportion to direct cost. Whether idle capacity should rather be
  charged per GPU type or cluster is a policy question, not changed here.

## Not changed

- No `--json` shape changes; `loadedCost` values change only when a `shared` rule matched a priced record.
- `budgets()` splits a key on every `:`, so `label:app:x` (or a value containing `:`) budgets nothing; noted, not
  fixed here.
