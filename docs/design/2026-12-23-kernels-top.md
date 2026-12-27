# fleetops kernels: a --top it cannot read is a usage error

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

`fleetops kernels PROFILE [--top 5]` (`fleetops/tools/cmd/kernels.mjs`) lists the ops furthest below roofline as
kernel findings, ranked by the time each could recover, and `--top N` keeps the first N (help text in
`fleetops/tools/cmd/help.mjs`: "`fleetops kernels PROFILE [--top 5]`"). The value was passed as
`o.top ? +o.top : undefined` straight into `.slice(0, top)` in `kernelReport` (`fleetops/src/kernels.mjs`). Nothing
checked it. Reproduced on main with the TraceLens fixture `fleetops/tests/fixtures/tracelens/llama-node1-before`
(three ops below roofline, so three kernel findings by default):

| flags | main (exit 0 in every row) |
| --- | --- |
| `--top -1` | `slice(0, -1)`: the last op of the list is dropped, 2 findings |
| `--top abc` | `slice(0, NaN)`: no kernel findings; with no other finding the report says "every large op is near its roofline" |
| `--top 0` | `"0"` is a truthy string, so `slice(0, 0)`: the same as `abc` |
| `--top 2.5` | `slice(0, 2.5)` truncates: 2 findings |
| `--top` (no value) | `+true` is 1: 1 finding |

`--top abc` is the worst: the report says nothing is worth tuning on a profile with three ops at 40%, 47% and 72% of roofline.

## Fix

`kernelsFlagError(o)` checks `--top` before anything is read: when given, it must be digits only and 1 or more.
`kernelsCmd` prints `fleetops kernels: --top takes a whole number of ops, 1 or more (got "…")` to stderr (or
`{"error": …}` on stdout with `--json`) and sets exit code 2. This is the same shape as the open fixes for `fleetops
logs --limit` (#335), `calibrate serving --every` (#336) and `rollout plan --bake` (#337). The check is local to
`kernels.mjs`; `common.mjs`, `fleetops.mjs` and `help.mjs` are changed by another open pull request (#332).

With the value known good, `top` is passed as `+o.top` whenever it is given; usable values list exactly what they
listed before.

## Not changed

- `fleetops data import tracelens --top N` (`fleetops/tools/cmd/data.mjs`) reads `--top` the same unchecked way into
  `tracelens()` in `fleetops/src/adapters/tracelens.mjs`, where it cuts the ops, kernels and roofline rows stored. That
  writes to the store, so it deserves its own change and test; it is left for a follow-up.
- A bare `--vs` (no profile) still falls through to the one-profile report.
- `--top=3` is not read as `--top 3` by fleetops' argument parser anywhere; that is a parser-wide question.

## Tests

`fleetops/tests/kernels-top.test.mjs` imports the fixture through the CLI, then checks that each unusable value above
is exit 2 with the flag named and nothing on stdout (and `{"error": …}` with `--json`), and that `--top 1`, `2` and
`10` keep the first 1, 2 and all 3 findings of the default list. It fails on main.
