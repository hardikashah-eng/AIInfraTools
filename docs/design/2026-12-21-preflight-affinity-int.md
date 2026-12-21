# `aiinfra preflight`: `Gt` and `Lt` node affinity as the scheduler reads them

Date: 2026-12-21. Status: draft PR.

## Problem

`aiinfra preflight` (`bin/preflight.mjs`) answers "does the node agent DaemonSet land on every accelerator node?" by
evaluating the node agent's `nodeSelector`, required node affinity and tolerations against each node (`landsOn`).
`Gt` and `Lt` were compared with JavaScript `Number()`:

```js
case 'Gt': return has && Number(v) > Number((e.values || [])[0]);
```

`Number()` accepts what Kubernetes does not: `"580.95"` → 580.95, `"0x244"` → 580, `"1e3"` → 1000, `""` → 0, and
surrounding spaces. It also ignored extra requirement values. Reproduced on `main` with the repository's mixed fixture
(`tests/fixtures/preflight/mixed`), `nvidia.com/cuda.driver.major` set to `580` on `h100-a` and `0x244` on `h100-b`,
and a values file pinning the node agent to `nvidia.com/gpu.present In [true]` and `nvidia.com/cuda.driver.major Gt
[579]`: preflight reported "the node agent reaches all 2" NVIDIA nodes. The scheduler places it on `h100-a` only, so
`h100-b` would have no node agent and preflight printed no values to fix it. An empty label with `Lt` behaved the same.

## How Kubernetes matches them

`k8s.io/apimachinery/pkg/labels/selector.go`, `Requirement.Matches`: for `Gt` and `Lt`, a missing label is no match;
the label value is parsed with `strconv.ParseInt(val, 10, 64)` and a parse error is no match; other than exactly one
requirement value is no match; the requirement value is parsed the same way and a parse error is no match; then
`lsValue > rValue` (`Gt`) or `lsValue < rValue` (`Lt`). The API reference for `NodeSelectorRequirement.values`: "If the
operator is Gt or Lt, the values array must have a single element, which will be interpreted as an integer"
(https://kubernetes.io/docs/reference/kubernetes-api/common-definitions/node-selector-requirement/).

`strconv.ParseInt(s, 10, 64)` accepts an optional `+` or `-` sign and ASCII digits (leading zeros allowed), and rejects
anything outside int64.

## Fix

A local helper in `bin/preflight.mjs` parses both sides with `/^[+-]?[0-9]+$/` and `BigInt`, with exact int64 bounds,
and returns no match for a missing label, an unparsable value on either side, or `values` that is not one element.
Numbers in a values file (`values: [579]`) are read as their string, as `In` already does. The same rule as open PR
#263 applies to `inference-ops` `cuda-preflight`; the helper is duplicated rather than imported, because tools don't
share code (CONTRIBUTING.md) and the two PRs stay independent.

## Tests

`tests/preflight-affinity-int.test.mjs` (new file, so it merges with every open PR): unit cases on `landsOn` (accepted
and rejected label forms, missing label, requirement value counts and forms, number in values, a `Gt`+`Lt` window),
and the CLI end to end on a copy of the mixed fixture as above. Both fail on `main` and pass with the fix.

## Trade-offs and assumptions

- A Kubernetes API server rejects a `Gt`/`Lt` requirement whose value is not one integer at admission
  (`NewRequirement` validation), so such a values file would fail `helm install`. Preflight still says "no match" for it
  rather than raising a separate error; the install itself catches it.
- Only the node agent's affinity is evaluated with `Gt`/`Lt` today (the capacity check uses `nodeSelector` and
  tolerations only), so that is the only output that changes. `--json` shape is unchanged.
- Not run against a real cluster; the scheduler behaviour is taken from the apimachinery source above.
