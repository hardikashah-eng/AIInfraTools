# A repair that fails its re-test did not hold (gpu-health flakiness)

## Problem

`gpu-health flakiness` answers "Do repairs hold?" per repair kind and fault class, and marks a repair that holds less
than half the time "rarely holds: go straight to the next step". It judged a repair as failed only when the GPU later
moved to `suspect`, `quarantined` or `rma`.

The state machine (`assessHealth` in `src/health.mjs`) does something else when the re-test after a repair fails: it
moves the GPU from `quarantined` (or `remediate`) to `remediate`, the next step on the fault class's ladder. So on the
`ecc` ladder (`gpu-reset`, `node-reboot`, `rma`), a GPU reset whose diag failed, followed by a node reboot that fixed the
GPU, was reported as a GPU reset that held 7 and 30 days. The repairs that most need the "rarely holds" verdict were
the ones counted as successes.

A second failed diag while already in `remediate` (ladders with three or more steps before `rma`, such as `slow`) was not
recorded at all: `recordTransitions` skipped it because the state name did not change.

Reproduction on main: events `serving → quarantined → remediate → burnin → ready → serving`, a `gpu-reset` executed
before the `remediate` event and a `node-reboot` after it. Both repairs came out `{ 7: true, 30: true }`, hold rate 100%.

## Change

- `flakiness()`: the first event after a repair that sends the GPU to `remediate` also ends the repair (did not hold),
  like an event to `suspect`, `quarantined` or `rma`.
- `recordTransitions()`: a GPU that stays in `remediate` but whose `since` changed (the state machine sets `since` only
  when a diag fails and the ladder moves on) is recorded as a `remediate → remediate` event.

## Trade-offs and assumptions

- `since` changing inside `remediate` is taken to mean a failed diag. In `assessHealth` that is the only place it changes
  without the state name changing; if that changes, this check needs to follow.
- A repair done while the GPU is in repair and never followed by a diag still counts as held once the hold window has
  passed, as before.
- History written before this change has no `remediate → remediate` events, so old windows can still overstate repairs
  on long ladders until they age out.
- The `--json` shape is unchanged; only the hold values and rates change.
