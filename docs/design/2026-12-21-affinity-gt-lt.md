# `cuda-preflight`: evaluate `Gt` and `Lt` node affinity, so its own advice clears the blocker

Date: 2026-12-21. Status: draft PR.

## Problem

`aiinfra inference cuda-preflight` reports `driver-below-floor` (blocker) when a node's driver is below the floor of
the image's CUDA major (580 for 13.x, CUDA 13.0 release notes, table 2). One of the three actions it gives is to keep
the engine off those nodes with node affinity `nvidia.com/cuda.driver.major Gt 579`.

`schedulable()` evaluated only `In`, `NotIn`, `Exists` and `DoesNotExist`. Any other operator made the whole required
affinity "unevaluable", and every GPU node was then counted. So after a user applied the tool's own advice, the run
still listed the old-driver nodes as schedulable and still reported the same blocker, plus a note that the affinity
could not be evaluated.

Reproduced on main with the repository's example fleet (`inference-ops/examples/cuda-nodes.json`, with the older GFD
`nvidia.com/cuda.driver.major` label copied from `nvidia.com/cuda.driver-version.major`) and `chat-vllm`
(`vllm/vllm-openai:v0.35.0`, CUDA 13.2.1) pinned with `nvidia.com/cuda.driver.major Gt 579`: 6 schedulable nodes,
2 blocked, `driver-below-floor` on `a100-c1` (driver 570.124.06), "cannot evaluate" note. In the cluster, the scheduler
would never place the pod on `a100-c1`.

## Advice or evaluator?

The evaluator. `Gt` on the driver major is the Kubernetes way to express "driver at or above the floor": it keeps
working as new driver branches ship, where `In` on a list of majors goes stale. The scheduler evaluates it, so the
tool's model of where the pod can land was wrong, not the advice. Changing the advice to `In` would hide the gap for one
action while leaving any user's own `Gt`/`Lt` affinity mis-modelled.

## Fix

`Gt` and `Lt` are evaluated as `k8s.io/apimachinery`'s `labels.Requirement.Matches` does for the scheduler's node
affinity: the node's label value and the single requirement value are each parsed with `strconv.ParseInt(s, 10, 64)`;
a missing label, a label that does not parse (`580.95`, `0x244`, out of int64 range), or other than one requirement
value is no match. The Kubernetes API reference for `NodeSelectorRequirement.values`: "If the operator is Gt or Lt, the
values array must have a single element, which will be interpreted as an integer"
(https://kubernetes.io/docs/reference/kubernetes-api/common-definitions/node-selector-requirement/). Integers are
parsed with `BigInt` so the int64 bounds are exact.

`matchFields`, and an operator Kubernetes does not have, still make the affinity unevaluable, with the same note
(now listing Gt and Lt as evaluated).

## After

The same engine and fleet: 5 schedulable nodes, `a100-c1` is no longer counted, no `driver-below-floor`, no
"cannot evaluate" note. The V100 node (driver 580.65.06, so `Gt 579` keeps it) is still `arch-removed`, which the
action for that finding addresses separately.

## Trade-offs and assumptions

- A malformed `Gt`/`Lt` (no value, two values, `579.5`) now matches no node, as the scheduler's matcher does, where it
  used to count every node. The API server's validation should reject such a pod before it reaches a scheduler; the
  tool says "no GPU node … matches" rather than guessing.
- Label values are compared as base-10 int64 only, like Go's `strconv.ParseInt` (a leading `+` or `-` and leading
  zeros are accepted). Driver labels such as `nvidia.com/cuda.driver-version.full` (`580.95.05`) do not parse and
  never match `Gt`/`Lt`, exactly as in the cluster.
- Only `inference-ops/src/cuda-preflight.mjs` changes. `bin/preflight.mjs` (`aiinfra preflight`) has its own `Gt`/`Lt`
  using `Number()`, which accepts `580.95`, `''` and `0x244`; left for its own change.

## Not done

- The advice names the older GFD label `nvidia.com/cuda.driver.major`. A fleet that publishes only the newer
  `nvidia.com/cuda.driver-version.major` (as the example fleet does) would have that affinity match no node; the
  preflight now reports that honestly, but the advice could name whichever label the node carries. Left for its own
  change.
