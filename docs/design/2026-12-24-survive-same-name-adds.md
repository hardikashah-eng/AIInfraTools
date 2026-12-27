# inference survive: replicas added to two same-named deployments are reported per deployment

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`aiinfra inference survive` repairs a short fleet by adding one replica at a time to the cheapest deployment that
survives the worst short scenario (`repair()` in `inference-ops/src/survive.mjs`). It collected those adds in a map
keyed by `${model}\0${deployment name}`, and the entry's `site` was the site of the first deployment added to.

Deployment names are not required to be unique within a model (`normalize()` checks nothing of the kind), and a pool
named after its engine at two sites is a natural way to write a fleet. On main, with

```yaml
models:
  chat:  { demand_rps: 15, deployments: [ { name: vllm, site: dc1, replicas: 1, rps: 10, cost_per_hour: 4 },
                                          { name: vllm, site: dc2, replicas: 1, rps: 10, cost_per_hour: 2 } ] }
  embed: { demand_rps: 5,  deployments: [ { name: tei-a, site: dc2, replicas: 1, rps: 10, cost_per_hour: 1 },
                                          { name: tei-b, site: dc1, replicas: 1, rps: 10, cost_per_hour: 1 } ] }
```

the repair correctly adds one replica in dc2 (for `site dc1 down`) and one in dc1 (for `site dc2 down`), but reports
`{ deployment: vllm, site: dc2, replicas: 2, costPerHour: 6 }`. The text says `Cheapest fix: +2 chat at vllm`, and
fleetops' findings (which read `repair.adds`) say `add 2 replica(s) of vllm at dc2`: a fix that leaves chat 5 req/s
short when dc2 goes down, priced at a rate neither pool has.

(embed's deployments have distinct names only so that main keeps both site scenarios; with same names there too,
main's `scenarios()` drops `site dc2 down` as a copy, which is open PR #416's fix.)

## Fix

- `repair()` keys the map by the deployment object it adds to (the per-call copy), so each deployment gets its own
  entry with its own site, replicas and cost. Insertion order, and so output order, is unchanged.
- The text output adds the site in brackets to an add only when another add of the same model has the same
  deployment name: `+1 chat at vllm (dc2), +1 chat at vllm (dc1)`. Fleets with unique names print as before.

## Checked

- New `inference-ops/tests/survive-same-name-adds.test.mjs` (three tests, all fail on main, pass with the fix):
  the adds are two entries with sites dc2 and dc1 and costs 2 and 4 per hour; the analysis lists both short scenarios
  and one add per site; the CLI prints both sites.
- fleetops findings on the fixed JSON read `add 1 replica(s) of vllm at dc2, 1 replica(s) of vllm at dc1`.
- `inference-ops` suite and the root `npm test`; the existing survive tests (unique names) are unchanged.

## Trade-offs and assumptions

- `--json` keeps its shape (`model`, `deployment`, `site`, `replicas`, `costPerHour`); fleets with same-named
  deployments now get more entries in `repair.adds`. `addedPerMonth` was already right (it sums the entries).
- Two same-named deployments at the same site (in different zones) still print alike; an add carries no zone, and
  adding one would change `--json`. Giving the deployments distinct names avoids it.
- Duplicate names are accepted, not rejected: rejecting them would break fleets that run today.
