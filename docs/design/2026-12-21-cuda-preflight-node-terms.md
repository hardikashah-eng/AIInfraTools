# `aiinfra inference cuda-preflight`: empty node affinity terms and `matchFields`

Date: 2026-12-21. Status: draft PR.

## Problem

`cuda-preflight` decides which GPU nodes each engine can be scheduled to (`schedulable` in
`inference-ops/src/cuda-preflight.mjs`) and then checks the engine's image only on those nodes. A required
`nodeSelectorTerm` was read as `term.matchExpressions.every(...)`, which went wrong in two ways:

- **An empty term matched every node.** `[].every(...)` is `true`, so `nodeSelectorTerms: [{}]` (or
  `[{ matchExpressions: [] }]`) counted every GPU node. The Kubernetes API reference for `NodeSelectorTerm`: "A null or
  empty node selector term matches no objects. The requirements of them are ANDed."
  (https://kubernetes.io/docs/reference/kubernetes-api/core/pod-v1/#NodeAffinity). Such a pod is scheduled nowhere.
- **`matchFields` made the whole affinity unevaluable.** Any term with `matchFields` dropped every term and counted every
  GPU node (with a note), so an engine pinned to some nodes by name got findings for nodes it never runs on.

Reproduced on `main` (1b9105c) with the example fleet (`inference-ops/examples/cuda-nodes.json`) and the
`chat-vllm/vllm` engine from `cuda-engines.yaml`:

| required terms | `main` | this change |
| --- | --- | --- |
| `[{}]` | `blocker`, 6 schedulable, 2 blocked | `unknown`, 0 schedulable, note "only empty terms" |
| one `matchFields: metadata.name In [h100-…]` term per H100 node | `blocker`, 6 schedulable, 2 blocked, "cannot evaluate" note | `warning`, 4 schedulable, 0 blocked |

The same defect in `bin/preflight.mjs` (`aiinfra preflight`) is fixed separately by #268; this change does not touch that
file or import from it, so the two merge in either order.

## How Kubernetes reads a term

From `k8s.io/component-helpers/scheduling/corev1/nodeaffinity` (used by the scheduler's NodeAffinity plugin), read from
memory of the source, not re-checked today:

- A term with neither `matchExpressions` nor `matchFields` is skipped (it selects nothing); terms are ORed.
- Within a term, `matchExpressions` (a label selector) and `matchFields` (a field selector) must both match.
- `matchFields` become a field selector that accepts `In` and `NotIn` with exactly one value; anything else fails to
  parse and that term matches nothing. The node's only field is `metadata.name`, and pod validation admits only that key.

## Fix

`termOk(node, term)` in `cuda-preflight.mjs`: a term with neither list matches nothing; otherwise every `matchFields`
entry must match the node's name (`fieldOk`) and every `matchExpressions` entry its labels (unchanged `EVAL`). A node
known only from DRA or a CSV without labels still matches a term's `matchExpressions` (as before, and said in a note), but
now has its `matchFields` checked against its name, and an empty term never matches it. Only an unknown expression
operator still makes the affinity unevaluable. When every term is empty, the engine gets the note "its required node
affinity has only empty terms (no matchExpressions or matchFields): Kubernetes schedules it on no node".

`inference-ops/docs/cuda-preflight.md` says the same. One assertion in `tests/cuda-preflight.test.mjs` that pinned the
old "matchFields cannot be evaluated" note now uses an unknown expression operator to reach that note.

## Tests

`inference-ops/tests/cuda-preflight-node-terms.test.mjs` (new file): empty and null terms, an empty term beside a
matching one, unlabeled nodes, `matchFields` `In`/`NotIn`, ANDed with `matchExpressions` and ORed across terms, what the
API server would reject, and the example fleet end to end. All three tests fail on `main` and pass with the fix.

## Trade-offs and assumptions

- A `matchFields` entry the API server would reject (another key or operator, other than one value) is read as no
  match rather than reported as an error, as #268 does; `kubectl apply` would fail on it anyway.
- `nodeSelectorTerms: []` stays "no constraint": the API server rejects it ("must have at least one node selector
  term"), so it never reaches a scheduler.
- The node name compared is the one the input gives (`metadata.name`, DRA `nodeName`, the CSV `node` column). A CSV that
  names nodes differently from the cluster would make a `matchFields` pin miss them.
- The `--json` shape is unchanged; the `notes` strings and the counts for these two cases change.
- Not run against a real cluster.
