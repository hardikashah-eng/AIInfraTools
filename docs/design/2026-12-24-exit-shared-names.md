# exit: one add per deployment entry, not per name

Date: 2026-12-24. Area: `inference-ops/src/exit.mjs` (`plan()`), `inference-ops/src/commands/exit.mjs` (text).

## Problem

`plan()` repairs a model without a provider by adding one replica at a time at the cheapest surviving deployment or
allowed alternative, and collects the adds in a `Map` keyed by `d.name`. `survive.normalize` and `normalizeExit` do
not require names to be unique within a model (they only default a missing name to `MODEL-i` or `MODEL-alt-i`), and
a fleet that names its deployments after the engine (`vllm` at two sites) or lists an alternative under the same name
as a deployment repeats them. Every add after the first for a repeated name was folded into the first one's record,
which kept its `site`, `provider`, `alternative` flag and `leadTimeDays`; replicas, req/s and cost were summed.

On main, with a 30-day notice on provider `nc`:

```yaml
models:
  chat:
    demand_rps: 100
    deployments:
      - { name: vllm, site: a, provider: nc, replicas: 10, rps: 10, cost_per_hour: 2 }
      - { name: vllm, site: b, provider: self, replicas: 0, rps: 10, cost_per_hour: 3, lead_time_days: 5, max_replicas: 5 }
    alternatives:
      - { name: vllm, site: c, provider: other, rps: 10, cost_per_hour: 4, lead_time_days: 90 }
```

printed `add +10 × vllm (5 d)`, verdict `ready-with-adds`, and `--fail` exited 0. Five of those replicas are the
90-day alternative: the right verdict is `at-risk`, 60 days short, exit 3. The merged record always belongs to a real
add, so the lead time it reports is never longer than the true maximum: the error hides risk, it never invents it.

## Fix

Key the map on the planned deployment object itself (each entry of `m.deployments` is cloned once per plan, so the
object is unique per entry). Adds keep insertion order, so the output order is unchanged for unique names.

The text report and the unknown-lead-time reason name an add `NAME@SITE` only when another add of the same model has
the same name (`addLabel`), so reports for fleets with unique names are byte-for-byte the same.

## Alternatives considered

- Reject duplicate names in `normalizeExit`. Simpler to read, but it would turn fleets that `survive` accepts into
  errors for `exit`, and `survive` (which shares the fleet file) is being changed in another open PR.
- Key on `name + site`. Still merges two entries at one site with the same name (say, two pools on different
  providers behind one site name); the object key cannot.
- Add a `label` field to `--json`. Not needed: `site` is already on every add, and the shape stays the same.

## Trade-offs and assumptions

- `--json` keeps its shape; a model's `adds` may now hold two entries with the same `deployment`. A consumer that
  keyed adds by `deployment` alone would need `site` too. In this repo, `fleetops` findings read only `verdict`,
  `reasons` and `noticeDays`, and `evidence` packs the report as a file.
- `survive`'s own repair keys adds by model and deployment name too (`survive.mjs`), with the same merge for
  same-named deployments within one model; it is left alone here because an open PR changes that file.
