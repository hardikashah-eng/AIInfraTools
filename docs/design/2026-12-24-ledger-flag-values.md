# gpu-ledger: `--top`, `--format` and time flags it can't read

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`gpu-ledger/tools/ledger.mjs` checks which flags it is given (since
[2026-12-22-ledger-cli-args.md](2026-12-22-ledger-cli-args.md)) but not most of their values:

- `--top` went through `+(opt('top') || 10)`. `--top abc` is `NaN`, and `export.mjs` cuts the group table at
  `Math.max(top, 25)` and the savings at `top`, so both came out empty, exit 0. `--top 0` and `--top -3` emptied the
  savings the same way. On `gpu-ledger demo` the report then lists none of its 13 savings ($51,382 a month) and reads
  as nothing to save; `insights --top abc` prints "Where to save (per month):" and nothing under it. `--top 2.5` printed
  "… 10.5 more".
- `report --format bogus` fell through to text.
- `--from`, `--to` (report, insights, showback, focus, import philly) went through `time()`, which returns `NaN` for a
  value it can't read; the ledger then stopped on "Invalid time value", naming no flag. `--now` already had a check.
- `Date.parse` rolls a date that doesn't exist into the next month (V8: `Date.parse('2026-02-30')` is 2 March), so
  `--to 2026-11-31` billed up to 1 December with no word.
- `import maas --origin nope` passed `NaN` to the importer: every record got `start: null`, the summary said
  "NaN GPU-h", exit 0.

## Fix

- `timeOf(flag)`: unset is `undefined`; otherwise epoch seconds or an ISO date, and when the value starts `YYYY-MM-DD`,
  that day must exist (`Date.UTC` of the parts gives back the same `YYYY-MM-DD`). Otherwise
  `--flag takes an ISO date or epoch seconds (got …)`, the wording `--now` already used. Used for `--from`, `--to`,
  `--now`, `--origin`.
- `topOr(default)`: `Number(value)` must be an integer of 1 or more (the rule `focus-tokens --top` already applies),
  default 10, or 20 for `insights`.
- `report --format` must be `text`, `md`, `json` or `html`.

A bad value stops the command before anything is printed or written (`--top` and `--format` before the usage is read).

## Exit code

Exit 1, as every other usage error of this CLI (unknown flag, missing value, `--now`, `--tolerance`,
`focus-tokens --top`), with one JSON error object under `--json`. Other tools in the repository (fleetops, the
inference commands, gpu-health) use exit 2 for usage errors; moving gpu-ledger to that would change the exit of
errors scripts already see, so it is left for a separate change.

## Not changed

- `--from` after `--to` still gives an empty window and a $0 report, exit 0.
- `focus-tokens` keeps its own `--top`, `--format` and `--from/--to` checks (already strict; its dates are days).
- `showback --period` was already refused by `export.mjs`.
- No `--json` shape changes.

## Tests

`gpu-ledger/tests/cli-flag-values.test.mjs`: all six tests fail on main and pass with the fix.
