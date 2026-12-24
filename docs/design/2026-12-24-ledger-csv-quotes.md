# harness-ledger: task and outcome CSVs read quoted cells

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

harness-ledger reads CSV in two places, and both split each line on every `,`:

- `harness-ledger outcomes FILE.csv` (`tools/harness-ledger.mjs`): a header row, then one task per row
  (`task`/`session`, `run`, `model`, `cost`, `calls`, `outcome`/`resolved`, …), passed to `tasksFromRows`.
- `--outcomes FILE.csv` (`loadOutcomes` in `src/ledger.mjs`, used by `report`, `scan`, `economics`): a header row,
  then `session,outcome` by position.

A quoted field holding a comma is ordinary CSV (RFC 4180 §2, items 5–7), and task names are free text. Reproduced on
main with

```
task,run,cost,calls,outcome
"refactor, then test",r1,2.0,10,failure
fix-bug,r1,1.0,5,success
```

The first row became `task='"refactor'`, `run='then test"'`, `cost='r1'` (0), `calls='2.0'`, `outcome='10'`
(failure). That run has no successes, so `outcomeReport` skipped it, and `r1` was reported as 1 task, 100% success,
$1.00 per success, 0% of spend on failures — exit 0, the skipped run named only in the text header. The right answer
is 2 tasks, 50%, $3.00 per success, 67% on failures. For `--outcomes`, the row `"s,1",success` mapped session `"s` to
`unknown` and session `s,1` had no outcome.

## Fix

Reuse the quote-aware reader the repo already has instead of writing another:

- `gpu-ledger/src/adapters.mjs` already defines `splitCsv` (one line → cells; `"` opens and closes quoting, `""`
  inside quotes is one `"`) and exports `parseCsv` (header row → objects). `splitCsv` is now exported too.
- `src/outcomes.mjs` gains `tasksFromCsv(text, { run })`: `parseCsv`, then each cell trimmed (as the old reader
  trimmed), then `tasksFromRows`. An empty file gives no tasks, as before. The CLI's `outcomes` command calls it.
- `loadOutcomes` keeps its positional `session,outcome` contract (FORMATS.md) and maps each line through `splitCsv`.

harness-ledger already imports `gpu-ledger/src/core.mjs` (for the rate card), so importing a second gpu-ledger file
follows the existing layout. `scripts/build-skills.mjs` adds `src/adapters.mjs` to the gpu-ledger files the
harness-ledger skill ships; `adapters.mjs` imports only `node:fs`, `node:readline` and `./core.mjs`, which the skill
already has. The npm package already ships all of `gpu-ledger/`, so nothing new is packed beyond the changed source lines.

## Alternatives

- **inference-ops' `parseCsv`** (`inference-ops/src/cli.mjs`) is full RFC 4180 (line breaks inside quotes), but it
  turns numeric-looking cells into numbers, so a task id `007` would become `7`; and `cli.mjs` is a larger module to pull
  into the harness-ledger skill.
- **fleetops' `csvRows`** (openrca/tracelens adapters) is a streaming generator over chunks, built for large traces.
- **A new reader in harness-ledger** would be a fourth copy of the same twenty lines.

A side effect, from `parseCsv` skipping blank lines: a blank line inside a task CSV no longer counts as one more failed
task with no name and no cost (on main, two successes with a blank line between them read as 3 tasks, 67% success).

## Not changed

- A line break inside a quoted cell is still not supported: `gpu-ledger`'s reader splits lines first. Task CSVs written
  by the tools this reads (SWE-bench exports, spreadsheets of runs) keep one task per line.
- A byte order mark before the header is still read as part of the first header name (as before).
- No `--json` shape changes; unquoted files read exactly as before (the existing CSV cases in `tests/edges.test.mjs`
  still pass).

## Tests

`harness-ledger/tests/outcomes-csv-quotes.test.mjs` (all three fail on main):

- the CLI's `outcomes --json` on the file above: one run, 2 tasks, 1 success, cost 3, `costPerSuccess` 3,
  `failShare` 2/3, nothing skipped;
- `tasksFromCsv` with doubled quotes, CRLF line ends, padded cells, blank lines and an empty file;
- `loadOutcomes` with a quoted session id holding a comma.
