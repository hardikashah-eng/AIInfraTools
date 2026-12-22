# aiinfra airgap: `--flag=value`, unknown flags, missing values and bare arguments

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`bin/airgap.mjs` found each option with `argv.indexOf('--registry')`, `argv.indexOf('--tag')` and
`argv.indexOf('--out')`, taking the next argument when it didn't start with `--`. Anything else on the line was
never looked at. On main, with the chart at appVersion 0.8.1:

- `aiinfra airgap --registry registry.corp.example/ai --tag=0.9.0 --out=airgap/` printed the plan for tag 0.8.1
  (every mirrored image name, the mirror script and the values file carry the tag), wrote nothing, and exited 0. The
  person meant to mirror 0.9.0 and to get five files in `airgap/`.
- `--registry=REG` was refused as "no registry", which at least failed, but with a message that hid the cause.
- A misspelt flag (`--tagg 0.9.0`, `--output DIR`) was dropped with no message, so the plan was for the default tag,
  or nothing was written.
- `--out` at the end of the line, or followed by another flag, read as no `--out`: the plan was printed and nothing
  written, exit 0.
- A bare argument (`aiinfra airgap --registry REG airgap/`, the folder given without `--out`) was dropped.
- A flag given twice kept the first value without a word.

## Fix

A small parser in `bin/airgap.mjs`, the same shape as the one in `bin/report.mjs`'s fix (#289), with the flags read
from the code and every caller (the usage text, README, `docs/DEPLOY.md`, `docs/design/2026-12-12-airgap-bundle.md`,
`tests/airgap.test.mjs`; `mcp/server.mjs` reaches airgap only through `run_command`, with whatever args an agent
gives; no workflow or skill runs it): two switches (`json`, `help`, plus `-h`) and three value flags (`registry`,
`tag`, `out`). For each argument:

- `--k=v` splits at the first `=`.
- A flag in neither set is an error naming it; so is a bare argument.
- A value flag with no value (end of line, next argument a flag, or `--k=`) is an error.
- `--json=…` or `--help=…` is an error; switches never take the next argument.
- A value flag given twice is an error.

Errors are collected while parsing and reported at the start of `main()`, after the `--help` check, through airgap's
existing error path: `aiinfra airgap: …` and the usage on stderr, exit 2.

## Trade-offs and assumptions

- A flag given twice is refused rather than last-one-wins (#289's choice) or first-one-wins (main's behaviour). The
  output is a mirror plan for a security review; picking one of two registries silently is the riskier default.
- A bare argument is refused rather than read as `--out`. The usage never offered it, and writing files to a guessed
  place is worse than an error.
- An unknown flag's value also shows as an unexpected argument (`unknown flag --tagg; unexpected argument 0.9.0`).
  Both are named; guessing whether the next argument was meant as a value is not worth it.
- `--help` (or `-h`) still wins over a bad flag on the same line.
- Exit code stays 2 for usage errors, as airgap already used for a bad registry or a non-empty `--out`.
- A script that passed a flag airgap never read now fails instead of running. Assumed: such a flag was a mistake its
  author would want to hear about.

## Not changed

Commands spelt with `--flag value` read as before, so does the MCP `run_command` path. `plan()`, `files()` and
`write()` are unchanged, and `bin/plan.mjs`, which imports `readChart`, `rbac` and `ports` from airgap, is not
affected. No `--json` output changes. `bin/airgap.mjs` is not bundled into any dist page or skill. The regression tests
are in `tests/airgap-args.test.mjs`; four of its five fail on main (the `--help` test passes on both).
