# fleetops data import: a --top or --limit it cannot read is a usage error, and nothing is stored

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

Three `fleetops data import` sources take a count that cuts how many rows go into the store
(`fleetops/tools/cmd/data.mjs`, `importSource`):

- `tracelens --top N` was passed as `o.top ? +o.top : undefined` to `tracelens()` in
  `fleetops/src/adapters/tracelens.mjs`, which cuts the `op` and `kernel` levels with `.slice(0, top)` and each
  roofline sheet with `.slice(0, top)` after sorting by time (default 30).
- `azure-llm --limit N` and `acme --limit N` were passed as `o.limit ? +o.limit : Infinity` to `azureLlm()` and
  `acme()` in `fleetops/src/adapters/public.mjs`, which push a row and then stop when `out.length >= limit`.

Nothing checked either value, and the import exited 0. Reproduced on main (`e2b4672`) with the TraceLens fixture
`fleetops/tests/fixtures/tracelens/llama-node1-before` (3 ops, 2 kernels, 3 roofline rows) and a five-row Azure LLM
CSV:

| flags | main (exit 0 in every row) |
| --- | --- |
| `tracelens --top abc` | `slice(0, NaN)`: 12 records stored, no op, kernel or roofline rows |
| `tracelens --top 0` | `"0"` is a truthy string, so `slice(0, 0)`: the same as `abc` |
| `tracelens --top -3` | `slice(0, -3)`: the last 3 of each level dropped (all of them in this report) |
| `tracelens --top 2.5` | `slice(0, 2.5)` truncates: 2 ops |
| `tracelens --top` (no value) | `+true` is 1: 1 op, 1 kernel, 1 row per roofline sheet |
| `azure-llm --limit abc` | `n >= NaN` is never true: all 5 rows stored |
| `azure-llm --limit 0`, `-3`, bare | the check runs after the first push: 1 row stored |
| `azure-llm --limit 2.5` | 3 rows stored |

These are worse than a wrong printout: the records stay in the store for every later command that reads them
(`fleetops kernels` for the TraceLens rows). Rows stored past the count stay, because a re-import appends with dedupe and never removes;
rows a bad cut left out come back only if someone notices and re-imports.

## Fix

`importFlagError(src, o)` in `data.mjs` checks the count flags the named source reads (`COUNT_FLAGS`: tracelens
`top`; azure-llm and acme `limit`). When given, a value must be digits only and 1 or more. It is called in two places,
both before any write:

- `dataCmd` for `data import SOURCE FILE…`: prints `fleetops data import SOURCE: --top takes a whole number of rows per
  level, 1 or more (got "…")` to stderr (or `{"error": …}` on stdout with `--json`) and sets exit code 2. Same shape
  as the open fix for `fleetops kernels --top` (#338) and the other open flag fixes (#335, #336, #337).
- the top of `importSource`, which throws the same reason. That covers callers other than the CLI's own import:
  `data import auto` after a file is recognized (an Azure LLM CSV is recognized by its header in
  `fleetops/src/bundle.mjs`), bundle entries, `fleetops logs`. Those report it as an error (exit 1 or a per-file
  error) rather than exit 2.

A flag the source does not read is not checked, so `--top` on `vllm` is ignored as before. Usable values store exactly
what they stored before.

## Not changed

- Other number flags of `data import` read the same unchecked way but do not cut rows: `--window` (vllm, genai, epp,
  mountstats, gentd26, swissai), `--step` and `--log-step` (philly-gpu, rcaeval), `--year`, `--utc-offset`
  (kernel-log), `--rank` (kineto, tracelens), `--capacity-gb` (lmcache), `--isl` (mlperf). A bad value there gives
  NaN fields or a wrong window rather than missing or extra rows; each deserves its own check and test.
- `fleetops data query --limit` (a read, not a write) is unchanged.
- `--top=3` is not read as `--top 3` by fleetops' argument parser anywhere; that is a parser-wide question.

## Tests

`fleetops/tests/data-import-count-flags.test.mjs` runs the CLI against a fresh store for each unusable value above
and checks exit 2, the reason on stderr (or as JSON with `--json`), and that `data query` finds no record of the kind
the source writes. `--top 1` keeps 1 op, 1 kernel and all 8 timeline rows; `azure-llm --limit 2` stores 2 rows.
`importSource` throws before writing for `auto` on an Azure CSV with `--limit abc` and for a bare `--top`. Four of the
five tests fail on main (the fifth checks that `--top 1` still works).
