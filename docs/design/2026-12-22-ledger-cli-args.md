# gpu-ledger: `--flag=value`, unknown flags and missing values

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`gpu-ledger/tools/ledger.mjs` read its arguments with a hand-written loop: `--k` took the next argument as its value
unless that started with `--`, and anything else was stored under whatever followed the `--`. So:

- `--from=2026-11-10` was stored under the key `from=2026-11-10` and never read. `report`, `insights`, `showback` and
  `focus` then used the whole file. Reproduction on main, with `gpu-ledger demo --out d`:
  `gpu-ledger report --usage d/usage.jsonl --config d/ledger.json --from=2026-11-10 --to=2026-11-12` prints
  "2026-11-09 00:00 → 2026-11-16 00:00 UTC (7.0 days) … $25,462"; with `--from 2026-11-10 --to 2026-11-12` it prints
  "(2.0 days) … $7,920". `--usage=FILE` failed with "--usage usage.jsonl" though a file was given.
- A misspelt or unknown flag (`--form`, `--frm`) was stored and never read, with no message.
- A value flag at the end of the line, or followed by another flag (`--from --to T`), was set to `true`, which `opt()`
  reads as unset: dropped with no message.
- `--json` and `--help` took the next argument as their value: `gpu-ledger --json report …` swallowed `report`, so
  there was no command, and since `--json` hides the help text, it printed nothing and exited 0.

## Fix

The loop now knows the tool's flags: two that take no value (`json`, `help`) and the value flags the commands read
(the `opt(...)` calls in `ledger.mjs`, plus the config parts `loadConfig` reads). For each `--` argument:

- `--k=v` splits at the first `=`, so `--map=start=Begin` keeps `start=Begin`.
- A flag that is not in either set is an error naming it.
- A value flag with no value (end of line, next argument a flag, or `--k=`) is an error.
- `--json=…` or `--help=…` is an error; `--json` and `--help` never take the next argument.

Errors are collected while parsing and thrown at the start of `main()`, after the `--help` check, so they go through
the tool's existing error path: exit 1, `error: …` on stderr, or one `{ "error": … }` object on stdout under `--json`.

## Trade-offs and assumptions

- One flag set for the whole tool, not one per command: `gpu-ledger rates --bill x` is still accepted and ignored.
  A per-command set would catch more, but means a second list to keep in step with every command; the set here is read
  off the code, and every flag in the help text, the docs, the skill, the MCP server and the validation scripts is in it.
- Exit 1 for a bad flag, as for every other gpu-ledger error, not 2 as `fix-skew` uses: changing the tool's exit codes
  is outside this fix.
- `--help` still wins over a bad flag on the same line (`gpu-ledger --help --nope` prints the help), so the help is
  always one flag away.
- Not `node:util` `parseArgs`: it would need every flag declared with a type too, and it reports errors in its own
  words; the loop here is a few lines and keeps the tool's error messages.
- A script that passed a flag gpu-ledger never read now fails instead of running. Assumed: such a flag was a mistake
  the script's author would want to hear about.

## Not changed

Commands spelt with `--flag value` read as before. No `--json` output changes. The regression tests are in
`gpu-ledger/tests/cli-args.test.mjs` and fail on main.
