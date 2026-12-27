# ClusterProof explain: a share of the nodes that is a whole number of nodes

Date: 2026-12-22. Status: draft PR.

## Problem

`fleetops contract explain` turns a share of the cluster's nodes into a count, so a reader sees what the promise means:
`minHealthyNodes: 90 percent` on a 16-node cluster reads "At least 90% of the 16 nodes (15) are healthy". "At least"
rounds a fraction of a node up and "at most" (`maxNodes` of a straggler term) rounds it down, toward the promise.

`explain` (`fleetops/src/clusterproof/contract.mjs`) computed both as `round(x.base * nodes + 1e-9)` with `round` being
`Math.ceil` or `Math.floor`. The `+ 1e-9` keeps `Math.floor` from losing a node to floating-point error (0.29 × 100 is
28.999999999999996), but for `Math.ceil` it does the opposite: any share that is a whole number of nodes is pushed just
above it and rounded up to one node more.

Reproduced on `main` (1fccbb4) with `docs/examples/clusterproof/mi300x-neocloud.yaml`, its `nodes: 16` and
`minHealthyNodes` changed:

| nodes | minHealthyNodes | `main` says | right |
| --- | --- | --- | --- |
| 10 | 90 percent | (10) | 9 |
| 8 | 50 percent | (5) | 4 |
| 100 | 57 percent | (58) | 57 |
| 10 | 70 percent | (8) | 7 |
| 16 | 90 percent | (15) | 15 |

"At least 90% of the 10 nodes (10)" reads as a promise that every node is healthy at once, which is not what the
contract says. The 16-node example in the golden files is a fraction (14.4), which is why the tests did not catch it.

## Fix

The count is `value × nodes / 100` from the percent as written (not `base`, which is `value × 0.01` and carries its own
error: 57 × 0.01 is 0.5700000000000001), and the margin goes the direction that keeps a whole number:
`Math.ceil(v − 1e-9)` for "at least", `Math.floor(v + 1e-9)` for "at most". A margin of 1e-9 node is far below one node
for any cluster size a contract can name, and far above the error of one multiplication and one division of numbers
this size.

Only the explain lines change (text, and the same lines in `--json`). `validate`, `normalized` (the seam for the breach
checks, AIT-38/39/40) and the output schemas are unchanged; the breach checks are not written yet, so nothing else reads
the count.

## Tests

`fleetops/tests/clusterproof-node-share.test.mjs` (new; fails on `main`): whole-number shares (90% of 10, 50% of 8,
57% of 100, 70% of 10, 100% of 64) give that count; fractions still round toward the promise (90% of 16 → 15, 10% of
16 → 1, 30% of 10 → 3, 29% of 100 → 29). The golden files do not change.

## Trade-offs and assumptions

- "Toward the promise" for a fraction is kept as the existing docs and tests define it; this change does not revisit
  whether a contract's own text might round differently. A contract that cares should write `minHealthyNodes` in nodes.
- The count comes from the percent as written rather than from `base`; both describe the same quantity, and the
  written value has less floating-point error.
