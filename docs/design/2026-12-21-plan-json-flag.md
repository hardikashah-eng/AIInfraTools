# `aiinfra plan --json` before the target

Date: 2026-12-21. Status: draft PR.

## Problem

`aiinfra plan` (`bin/plan.mjs`, the installer's review step, see [2026-12-13-up-plan.md](2026-12-13-up-plan.md))
pulled its own flags out of the arguments with one helper, `take(k)`, which removes the flag and, when the next word
doesn't start with `--`, that word as its value. That is right for `--out FILE` and wrong for `--json`, which takes no
value. So in `aiinfra plan --json vm` the helper removed `vm` with `--json`, the target was gone, and the plan fell back
to auto-detect: on a machine where kubectl reaches a cluster it printed a plan for `k8s`, with "kubectl reaches
cluster …" as the reason, and no error or warning. The same plan written with `--out` and later run with
`aiinfra up --from-plan` installs on the detected target, not the one typed. `aiinfra plan vm --json` (flag last) was
never affected, which is why the existing CLI test passed.

## Change

`--json` is now read as a bare flag: every `--json` is removed from the arguments and nothing after it is touched.
`--out` keeps `take`, since it does take a value.

## Tested

`tests/plan.test.mjs`, "--json before the target keeps the target": with a probe where auto-detect would pick `k8s`,
`--json vm`, `vm --json` and `--json vm --site edge-1` all plan for `vm` with "given on the command line" as the reason,
and `--json vm --out p.json` writes and prints a `vm` plan. On main the first case fails (`k8s` instead of `vm`).

## Trade-offs and assumptions

- A word after `--json` that isn't a target or option now reaches `parseArgs` and fails loudly as an unknown option,
  where before it vanished. That is the intent; no documented usage put a value after `--json`.
- The target still has to come first once `--json`/`--out` are removed (unchanged): `plan --namespace ai k8s` is an
  error, as it was.
- The JSON output itself is unchanged, so `schemas/` needs no update.
