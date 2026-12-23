# fleetops rollout plan: no empty wave, no node in two waves

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`fleetops rollout plan` (`fleetops/src/rollout.mjs`, `plan`) orders the nodes to move (round-robin over racks and
SKUs) and cuts that order into a canary and waves. `--canary` and each of `--waves` is a running total: a count, or a
share of all the nodes, rounded up. The cuts were filtered so each had to be larger than the one before it **in the
list**, not the last one **kept**:

```js
[canaryN, ...waves].filter((c, i, a) => i === 0 || c > a[i - 1])
```

So 3, 1, 2, 8 (`--canary 3 --waves 10%,25%,100%` on 8 nodes) dropped the 1 but kept the 2, giving 3, 2, 8:

- wave 1 is `order.slice(3, 2)`, no nodes, yet it is queued in gpu-health's approval queue, needs a person's approval
  and bakes 6 h before the next wave can run;
- wave 2 is `order.slice(2, 8)`, which starts at the canary's third node: its `--apply` runs on that node again, and a
  regression after wave 2 rolls it back although the canary verified it.

The default `--canary 2` with `--waves 10%,25%,100%` on 6 nodes gives 2, 1, 2, 6 → 2, 2, 6: an empty wave 1.

Reproduction on main: an inventory of 8 H100 nodes on driver 550, `plan(store, { field: 'driver', version: '560',
canary: 3, waves: ['10%', '25%', '100%'] })` returns stages of 3, 0 and 6 nodes (9 for 8 nodes, `gpu-02` twice).

## Fix

Keep a cut only when it is larger than the last cut kept. Every node is then in exactly one stage, and no stage is
empty. Plans whose waves already grow (the documented `--waves 25%,100%`) give the same stages as before.

## Trade-offs and assumptions

- A wave that does not reach past the last one is dropped silently, as before (the old filter also dropped some).
  Warning about it was considered; the plan already prints each wave's node count, and the CLI has no warnings channel
  for `plan --json`.
- The waves are still not forced to end at 100%: `--waves 25%,50%` moves half the nodes and stops, as before.
- Saved plans made before the fix keep their stages; re-run `rollout plan` to get the corrected ones.

## Tests

`fleetops/tests/rollout-wave-cuts.test.mjs`: a canary larger than the first waves, the default canary with a 10% wave,
fixed sizes out of order, and growing waves (unchanged). The first three fail on main.
