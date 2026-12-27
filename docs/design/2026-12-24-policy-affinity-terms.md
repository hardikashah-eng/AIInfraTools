# inference policy: a workload is region-pinned only when every node affinity term pins it

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`aiinfra inference policy` checks that a serving workload carrying a data class (`data-class: eu-personal`) can only
be scheduled in regions the class allows. `pinnedRegions(spec, key)` in `inference-ops/src/policy.mjs` read the
region from a `nodeSelector`, else from `requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms`, collecting
every `In` value on the region key from every term.

The Kubernetes scheduler reads those terms the other way round ("Assigning Pods to Nodes", node affinity, from
memory of the Kubernetes documentation and the `NodeSelector` API reference): the terms are ORed, the expressions
inside one term are ANDed, and a null or empty term matches no node. So a second term that does not name the region
(a GPU-model term, an `Exists` or `NotIn` on the region, a `matchFields` on the node name) lets the pod land on a
matching node in any region.

On main, this Deployment passed with `0 errors, 0 warnings`, exit 0 under `--fail --strict`:

```yaml
labels: { data-class: eu-personal }        # class allowed: [eu-*]
nodeSelectorTerms:
  - matchExpressions: [{ key: topology.kubernetes.io/region, operator: In, values: [eu-west-1] }]
  - matchExpressions: [{ key: nvidia.com/gpu.product, operator: In, values: [NVIDIA-H100-80GB-HBM3] }]
```

Any H100 node in us-east-1 matches the second term. A residency gate that says "pinned" here is the false pass the
gate exists to prevent.

## Fix

`pinnedRegions` now:

- drops empty terms (no `matchExpressions` and no `matchFields`): they match no node;
- returns `null` (not pinned) as soon as one remaining term has no `In` on the region key;
- within one term, intersects the values of several `In`s on the region key (they must all hold);
- returns the union of the terms' values otherwise.

A `nodeSelector` region still wins, as before (the scheduler requires both, so the affinity can only narrow it).

`checkManifests` words the `workload/region-unpinned` finding for this case: "one of its required node affinity
terms sets no `<key>` In, and the terms are alternatives", with the fix "put a `<key>` In in every nodeSelectorTerms
entry". The rule, its level and the `--json` shape are unchanged.

## Tests

`inference-ops/tests/policy-affinity-terms.test.mjs` (fails on main, passes here): a GPU term, an `Exists` term and a
`matchFields` term each unpin; every-term-pinned gives the union; two `In`s in one term intersect; an empty term is
skipped; and the CLI with `--fail --strict` exits 3 on the Deployment above. `inference-ops/tests/policy.test.mjs`
asserted that a term with only `NotIn` still left the pod pinned to the other term's values; it now expects `null`,
and checks the union once that term gets its own `In`.

## Trade-offs

- `NotIn` and `DoesNotExist` on the region inside a pinned term are not subtracted: the report may list a region the
  pod can't actually reach (a false `workload/region`), never miss one it can.
- A term whose `In`s intersect to nothing matches no node and contributes no region; if every term is like that,
  the workload has no region and no finding (it can't be scheduled, so it can't leak).
- `preferredDuringScheduling…` is still ignored: it never pins.
