# fleetops inject: one id per injection, also within one second

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`run()` in `fleetops/src/inject.mjs` labels every live injection with
`` id: `inj-${prep.fault}-${Math.floor(now())}` ``: fault name and start time in whole seconds. Two live runs of one
fault that start in the same second get the same id. That happens without anything unusual:

- a `fleetops gameday` plan with `cooldownS: 0` (or `--cooldown 0`) whose steps are faults with no undo. `xid` and
  `ecc-dbe` have `revert: null`, so `run()` returns right after the apply commands, and the next step starts at once;
- two `fleetops inject … --live` processes started together, for example one per node from a shell loop.

The id is the injection's name everywhere it surfaces:

- `fleetops inject` prints it (`inj-xid-…: applied; label written to the store`), the handle to find the label again;
- `fleetops data query injection --where id=…` (via `whereFrom` in `fleetops/src/store.mjs`) is how it is found;
- `evalInjections` in `fleetops/src/bench.mjs` uses it as the row id that `rca bench --injections` and `gameday` print
  and put in `--json`, and as the name of the window it diagnoses when nothing was detected (`${inj.id}:window`).

Reproduced on main with two `xid` injections (node-03 and node-07) at the same clock and a fake runner:
both records got `inj-xid-1768478400`, `data query injection --where id=inj-xid-1768478400` returned both, and
`evalInjections` returned two rows with that one id, so a detected and a missed injection read the same.

## Fix

The id keeps its readable part and gains 32 random bits: `inj-<fault>-<start second>-<8 hex digits>`, from
`crypto.randomBytes(4)` (Node stdlib). The chance that two injections in the same second share an id is 1 in 2^32
per pair (birthday bound), which is far below how many faults a test cluster injects.

Alternatives considered:

- **Milliseconds instead of seconds.** Still collides for parallel processes, and in tests with an injected clock.
- **Node names in the id.** `xid` on two GPUs of one node, or the same fault twice on one node, would still collide.
- **Look up existing ids in the store first.** Two processes can both look before either writes; it also costs a scan
  of the `injection` kind on every run.

## Compatibility

Records already in a store keep the ids they were written with; nothing parses an id (the only use besides equality is
the `:window` suffix), so old and new ids mix. No `--json` schema changes: `id` stays a string.

## Not changed

- The CLI layer for `inject` and `gameday` (`fleetops/tools/cmd/incidents.mjs`) is changed by an open pull request
  (#367); this fix stays in `src/inject.mjs`.
- `rca bench --min-top1/--min-top3` with a value that is not a number compares against `NaN` and never fails the bar
  (`incidents.mjs`, same open pull request); left for after #367.
