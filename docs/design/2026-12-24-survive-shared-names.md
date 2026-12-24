# inference survive: a failure that takes down deployments named like another's is no longer dropped

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`aiinfra inference survive` builds one scenario per site, zone and provider, plus the listed ones, and then merges
scenarios that take down the same deployments (an API's site and its provider are one failure). The merge key in
`scenarios()` (`inference-ops/src/survive.mjs`) was the sorted list of the names of the deployments each scenario
takes down, over every model in the fleet.

Deployment names are only unique within a model. Two models that both name deployments `primary` and `backup` (or
`api`, `neocloud`, `dc1`, as the example fleet does) give the same key to scenarios that take down different
deployments. On main, with

```yaml
models:
  chat:  { demand_rps: 10, deployments: [ { name: primary, site: dc1, replicas: 2, rps: 8 }, { name: backup, site: dc2, replicas: 2, rps: 8 } ] }
  embed: { demand_rps: 20, deployments: [ { name: primary, site: dc2, replicas: 3, rps: 8 }, { name: backup, site: dc1, replicas: 1, rps: 8 } ] }
```

`site dc1 down` and `site dc2 down` both have the key `backup,primary`, so `site dc2 down` was dropped. The report
said `Failure domains: 1 scenarios × 2 models; every model carries its peak in every scenario`, the repair added
nothing, and `--fail` exited 0, although embed has 8 of its 20 req/s left when dc2 is down.

## Fix

The key is the list of the deployments' positions in the fleet (models in file order, deployments in list order), so
two deployments are the same only when they are the same entry. One line in `scenarios()`; `isDown`, `evaluate` and
`repair` are unchanged (they already work per model).

## Checked

- New `inference-ops/tests/survive-shared-names.test.mjs`: both site scenarios are kept; scenarios that take down the
  same deployments are still merged (`site api` and `provider api`); `analyse` reports embed short by 12 req/s in
  `site dc2 down` and repairs it with +2 at embed's `backup`; the CLI with `--fail` exits 3. Three of the four fail on
  main (the merge test passes on both).
- `inference-ops` suite and the root `npm test`.

## Trade-offs and assumptions

- Fleets whose deployment names repeat across models now list more scenarios, and may newly fail `--fail`: that is
  the fix. Fleets with unique names (the example) give the same output.
- `--json` shape is unchanged; only which scenarios appear can change.
- `exit` imports `normalize` only, not `scenarios`, so it is unaffected.
- Same-named deployments within one model are told apart too; they were merged before only when every other name in
  the scenario matched as well.
