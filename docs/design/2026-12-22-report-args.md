# aiinfra report: `--flag=value`, unknown flags, missing values and bare arguments

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`bin/report.mjs` read its arguments with a hand-written loop: an argument not starting with `--` was skipped, `--k`
took the next argument as its value unless that started with `--` (then it was `true`), and anything else was stored
under whatever followed the `--`. So, run from a folder with no `fleet-data/` on main:

- `aiinfra report --store=/tmp/s --model=llama33-70b --gpu=H100 --json` stored the keys `store=/tmp/s`,
  `model=llama33-70b` and `gpu=H100`, none of which is read. The record says `"store": "<cwd>/fleet-data"`,
  `"model": null`, `"plan": null`, and the text page says "not sized (no model and GPU)", exit 0. Spelt with spaces,
  the same line sizes 40 GPUs. `--format=md` printed text; `--set=tpot=50` was dropped.
- A misspelt or unknown flag (`--modle`, `--gpu_rate`) was stored and never read, with no message.
- A bare argument (`aiinfra report /tmp/s`, the store given without `--store`) was skipped, with no message.
- A value flag at the end of the line or followed by another flag (`--harness --json`) was `true`, which `gather()`
  reads as not given: the page says "no agent trace given (--harness)" though one was asked for.

## Fix

The loop now knows the report's flags, read from the code and every caller (the usage comment, `mcp/server.mjs`'s
`infra_report`, `tests/report.test.mjs`, README, `skills/harness-ledger/SKILL.md`, `schemas/README.md`, `video/README.md`):
three that take no value (`json`, `demo`, `help`) and ten that do (`store`, `model`, `gpu`, `harness`, `gpu-rate`,
`days`, `outcomes`, `tasks-per-day`, `set`, `format`). For each argument:

- `--k=v` splits at the first `=`, so `--set=tpot=50` keeps `tpot=50`.
- A flag in neither set is an error naming it; so is a bare argument.
- A value flag with no value (end of line, next argument a flag, or `--k=`) is an error.
- `--json=…`, `--demo=…` or `--help=…` is an error; those three never take the next argument.
- `--format` other than `text` or `md` is an error (before, `--format html` printed text).

Errors are collected while parsing and thrown at the start of `main()`, after the `--help` check, so they go through
the report's existing error path: `aiinfra report: …` on stderr, exit 1.

## Trade-offs and assumptions

- A bare argument is refused rather than read as the store. Reading it as the store would be friendlier, but the
  usage never offered it, and the other `aiinfra` commands don't agree on what a bare argument means.
- An unknown flag's value then also shows as an unexpected argument (`unknown flag --modle; unexpected argument x`).
  Both are named, so the line is still clear; guessing whether the next argument was meant as a value is not worth it.
- `--help` still wins over a bad flag on the same line (`aiinfra report --help --nope` prints the usage).
- No JSON error object under `--json`: the report never had one, and its callers (`bin/aiinfra.mjs`, the MCP server)
  already read the stderr line and the exit code. Adding one would be a `--json` contract change.
- Values are not checked further (`--days abc` still reaches harness-ledger, which reports its own error).
- A script that passed a flag the report never read now fails instead of running. Assumed: such a flag was a mistake
  its author would want to hear about.

## Not changed

Commands spelt with `--flag value`, and the MCP `infra_report` tool, read as before. No `--json` output changes.
`gather()` and `render()`, which the tests call directly, are unchanged. `bin/report.mjs` is not bundled into any dist
page or skill. The regression tests are in `tests/report-args.test.mjs`; five of its six fail on main (the `--help`
test passes on both).
