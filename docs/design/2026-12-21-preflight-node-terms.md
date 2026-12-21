# `aiinfra preflight`: empty node affinity terms and `matchFields`

Date: 2026-12-21. Status: draft PR.

## Problem

`aiinfra preflight` (`bin/preflight.mjs`) answers "does the node agent DaemonSet land on every accelerator node?" by
evaluating the node agent's `nodeSelector`, required node affinity and tolerations against each node (`landsOn`). A
term was read as `(term.matchExpressions || []).every(...)`, which is wrong in two ways:

- **An empty term matched every node.** `[].every(...)` is `true`, so `nodeSelectorTerms: [{}]` (or
  `[{ matchExpressions: [] }]`) read as "reaches every node". The Kubernetes API reference for `NodeSelectorTerm`: "A
  null or empty node selector term matches no objects. The requirements of them are ANDed."
  (https://kubernetes.io/docs/reference/kubernetes-api/core/pod-v1/#NodeAffinity; the same text is the comment on
  `NodeSelectorTerm` in `k8s.io/api/core/v1/types.go`). Such a node agent is
  scheduled nowhere.
- **`matchFields` were ignored.** A term holding only `matchFields: [{ key: metadata.name, operator: In, values: [h100-a] }]`
  read as an empty `matchExpressions` list, so as matching every node. The scheduler compares `matchFields` with the
  node's fields, of which it builds one, `metadata.name`.

Reproduced on `main` (ba805f5) with the repository's mixed fixture (`tests/fixtures/preflight/mixed`): a values file
pinning the node agent to `metadata.name In [h100-a]` reported "the node agent reaches all 2" NVIDIA nodes (and every
AMD, Gaudi and Trainium node), and printed no values to fix it. The scheduler places it on `h100-a` only. With a single
empty term, preflight reported every node reached; the scheduler places it on none.

## How Kubernetes reads a term

`k8s.io/component-helpers/scheduling/corev1/nodeaffinity/nodeaffinity.go`, which the scheduler's NodeAffinity plugin
and the DaemonSet controller use:

- `NewLazyErrorNodeSelector` skips a term with neither `matchExpressions` nor `matchFields` ("nil or empty term selects
  no objects"); the terms are ORed.
- Within a term, `matchExpressions` (as a label selector) and `matchFields` (as a field selector) must both match.
- `matchFields` become a field selector with `nodeSelectorRequirementsAsFieldSelector`: `In` and `NotIn` only, each
  with exactly one value; anything else is a parse error and that term matches nothing. The node's fields are
  `{ "metadata.name": node.Name }` (`extractNodeFields`). Pod validation (`validateNodeFieldSelectorRequirement` in
  `k8s.io/kubernetes/pkg/apis/core/validation`) admits only the key `metadata.name`.

## Fix

`termOk` in `bin/preflight.mjs`: a term with neither list matches nothing; otherwise every `matchExpressions` entry
(unchanged `exprOk`) and every `matchFields` entry (`fieldOk`: `metadata.name`, `In` or `NotIn`, one value) must match.
`nodeAgentValues` now passes the missed node's name to `landsOn`, so a `matchFields` term counts when it decides whether
a missed node needs a new term, and prints a term's `matchFields` next to its `matchExpressions` so the values it
suggests keep the user's own pin (before, a `matchFields`-only term was printed as `matchExpressions: []`, an empty term).

The reason string stays `none of the node affinity labels`, because `tests/preflight-affinity-int.test.mjs` (#265) asserts it.

## Tests

`tests/preflight-node-terms.test.mjs` (new file, so it merges with every open PR): `landsOn` with empty and null terms,
an empty term beside a matching one, `matchFields` `In`/`NotIn`, ANDed with `matchExpressions` and ORed across terms,
and what the API server would reject; then the mixed fixture end to end with a `matchFields` pin and with a single
empty term, checking that the values printed reach every node when applied. All four tests fail on `main` and pass with
the fix.

## Trade-offs and assumptions

- A `matchFields` entry the API server would reject (another key, another operator, other than one value) is read as
  no match rather than reported as an error; `helm install` would fail on it anyway.
- The scheduler ignores `matchFields` for a node with no name (`len(nodeFields) > 0`); every real node has a name, so
  `landsOn` does not copy that case.
- `nodeSelectorTerms: []` is still read as no constraint. The API server rejects it ("must have at least one node
  selector term"), so it never reaches a scheduler; changing it would only change the message for a values file that
  cannot be installed.
- Not run against a real cluster; the behaviour is taken from the Kubernetes API reference and the source files named
  above. `--json` shape is unchanged.
