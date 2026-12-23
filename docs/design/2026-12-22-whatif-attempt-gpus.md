# `fleetops whatif`: GPUs of a job known by its attempts

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`fleetops whatif job:NAME --speedup …` measures a job's step from its `step` records (`s.job === NAME`) and turns
the predicted saving into GPU-hours and dollars a month from the GPUs the job holds at the end of the window
(`gpusOf` in `fleetops/src/whatif.mjs`). `gpusOf` kept only placements whose `job` was exactly `NAME`.

Two writers in this repo name a job's placements by attempt, `NAME#n`, while its steps keep `NAME`:

- `synthTraining` in `fleetops/src/goodput.mjs` (the demo week): `job: \`${job}#${attempt}\`` on every placement,
  `job` on every step.
- `jobLog` in `fleetops/src/adapters/philly.mjs`: `#n` on each placement of a job scheduled more than once.

`fleetops goodput` documents the convention ("job "name#n" = attempt n") and reads both forms through `base(id)`;
`api.mjs` and `evidence.mjs` also split on `#`.

Reproduction on main (the new test's last case): load `synthTraining({ t0: 2026-12-01 })` into a `MemStore` and run
`whatif` at `t0 + 3 d` for each job. All three (`pretrain-70b#14`, `sft-8b#5`, `rl-policy#2` live) return
`measured.gpus: undefined` and `impact: null`, so the CLI prints "GPUs unknown (no placements for it): add --gpus N
for GPU-hours". With the fix: 256, 64 and 32 GPUs, the sizes `synthTraining` gives them.

## Fix

- For `job:` scopes a placement matches when its `job` is `NAME` or its base (`String(job).split('#')[0]`) is
  `NAME`. Pool scopes are unchanged.
- Placements live at `to` are kept one per `pod`, else one per base job (was: per full job name), the newest by `t`.
  An attempt that was never given an end and was replaced by the next one is not counted next to it, as goodput ends
  it when the next attempt begins.

## Trade-offs and assumptions

- Assumes `#` in a job name is the attempt separator, as the rest of fleetops does. A job really named `a#b` with no
  attempts would also match `job:a`; no importer in the repo writes such names.
- Keying by base job means two live attempts without pods on different nodes count as one (the newest). Overlapping
  attempts of one job are a restart that has not been closed, so the newest is the one that holds GPUs.
- Not changed: a job whose placements are one record per node with no `pod` (possible through `data import custom`
  with `node` + `gpuCount`) still keeps only the newest record and undercounts. That is a separate change (it needs a
  per-node key and a rule for records that moved nodes) and is listed as a follow-up.
