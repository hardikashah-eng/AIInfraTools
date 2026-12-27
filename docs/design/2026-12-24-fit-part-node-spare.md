# Inference Sizer fit: on part of a node, the N+1 spare is one instance, not a copy of every serving GPU

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`inference-sizer/src/fit.js` answers "how much load does this hardware carry" by searching on the request rate and
asking, at each rate, whether the plan fits (`fits()`). The hardware comes as whole nodes (`--nodes N`) or as GPUs
(`--gpus N`). With at least one whole node it compares the plan's provisioned nodes, spare included, with the nodes
there are. Below one node's worth of GPUs it compared GPUs instead, as

```js
(p.chosen.gpus + (s.nPlus1 ? p.chosen.gpus : 0)) <= hw.gpus
```

so the production profile (N+1 on) needed twice the serving GPUs. The Sizer's own N+1 (`model.js` `plan()`,
`spareFor`) is room for one more instance of the largest layout, not a second fleet.

On main, `fleetops serving capacity --model llama31-8b --gpu H100 --gpus N` (ISL 2,000, OSL 400, TTFT 2 s, TPOT 50 ms):

| GPUs | instances (main) | req/s (main) | instances (fix) | req/s (fix) |
|---|---|---|---|---|
| 1 | doesn't fit: "needs 1 node(s)" | 0 | doesn't fit: "needs 2 GPU(s) with the N+1 spare" | 0 |
| 2 | 1 | 13.9 | 1 | 13.9 |
| 4 | 2 | 27.8 | 3 | 41.8 |
| 7 | 3 | 41.8 | 6 | 83.5 |
| 8 (one node) | 7 | 97.5 | 7 | 97.5 |

Seven GPUs carried less than half of what eight do. The same check sizes `fleetops serving fit --gpus N` (every model's
rate), `fleetops serving deploy --gpus N` without `--rate` (it deployed 2 replicas on 4 GPUs, now 3) and the longest
prompt (`maxPrompt`). `--nodes N`, the MCP tools (which pass `--nodes`), the What fits page (nodes only) and the edge
profile (no spare) are unchanged.

## Fix

`fits()` keeps the node comparison for whole nodes. Below a node it needs the serving GPUs plus, with N+1, the GPUs of
one instance of the largest layout: the aggregated instance, or the larger of the prefill and decode instances. It also
returns what it needed and in what unit, so `maxRate()`'s reason for "can't carry even a trickle" names GPUs on part of
a node instead of "needs 1 node(s)" for someone who has one GPU.

## Tests

`inference-sizer/tests/fit-part-node.test.mjs` (fails on main): 2, 4 and 7 H100s serve 1, 3 and 6 one-GPU instances;
the edge profile uses all 4; production rates rise with GPUs, and per serving instance 7 GPUs match one node of 8 to
within 2% (the bisection's resolution); one GPU names 2 GPUs with the spare; and `fleetops serving capacity --gpus 4
--json` reports 3 instances end to end.

## Trade-offs and assumptions

- The spare is counted as GPUs, not packed: below one node every instance sits in that node, so a first-fit packing
  would give the same answer for the layouts the Sizer makes (1 to 8 GPUs inside a domain).
- `--gpus` above one node but not a whole number of nodes (12 H100s) still rounds down to whole nodes (one node, 7 + a
  spare); the 4 extra GPUs are not used. That was already so and errs low; left for a separate change.
- The plan's own `provGPUs` (whole nodes, 8 on part of a node) still feeds `capacity --json`'s `production.provGPUs`;
  it is the Sizer's figure, not the hardware's, and is unchanged.
