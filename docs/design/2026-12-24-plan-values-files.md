# `aiinfra plan` reads your `--values` files

Date: 2026-12-24. Status: draft PR. Bug fix.

## Problem

`aiinfra plan` is the installer's review step: a person or a change ticket approves the plan, then
`aiinfra up --from-plan` runs exactly its command. On a Kubernetes target the command passes every `--values FILE`
to `helm upgrade --install` (`deploy/cloud/up.sh`, `VALUES+=(-f "$2")`), and `docs/DEPLOY.md` says the plan "reads
the chart and your `--values` files". It only hashed them for `--from-plan`. Every figure came from the chart's own
`values.yaml` (`readChart` and `requests()` in `bin/plan.mjs`), so a values file with

```yaml
fleetops:
  resources: { requests: { cpu: "2", memory: 16Gi } }
  persistence: { size: 500G, storageClass: premium-rwo, keep: false }
```

was reviewed as a 50Gi volume of the cluster's default class (gp3 on EKS), kept on uninstall, with a 2Gi request and
0.75 CPU / 2.56 GiB in total: the volume, its billing line and the totals a reviewer signs off on were not what helm
would install. Two smaller faults on the same path: `gib()` read any quantity without a binary suffix as bytes, so a
decimal `500G` (valid for the API server) counted as about zero; and a missing values file made `main` return the
string `ENOENT` as an exit code, which crashed with a Node stack trace (exit 1).

## Design

- `withValues(values, requests, files)` merges each values file over the chart, in command-line order, the way helm
  merges `-f` files: a mapping merges key by key, a scalar replaces, later files win. It flattens each file to the
  same dotted keys `readChart` produces (`fleetops.persistence.size`), so every place the plan already reads `v[…]`
  (size, storage class, keep, registry, image names, `watchKubernetes`) follows the files without further change,
  and it lifts `<section>.resources.requests.{cpu,memory}` into the per-section requests. YAML is read with the
  repository's own `parseYaml` (`inference-ops/src/cli.mjs`), which `aiinfra preflight` already uses for the same files.
- Only Kubernetes targets: up.sh hands `--values` to helm alone; the single-machine targets never read them.
- `image.tag` from a values file sets the plan's tag; `--image-tag` (a `--set`) still wins, as in helm.
- `gib()` uses `qty()` from `bin/preflight.mjs`: Ki/Mi/Gi/Ti and k/M/G/T. `storageGiB` is rounded to two places.
- The billing line names the storage class when one is set, instead of the target's default disk.
- `main` returns `e.code` only when it is an integer exit code; anything else is 2 with the one-line message.

## Trade-offs and assumptions

- `--set` values that up.sh adds from its own options still come from the options, not the files; that matches
  helm, where `--set` wins over `-f`.
- Arrays in a values file (tolerations, imagePullSecrets) are not flattened: the plan reads none today.
- `fleetops.enabled`, `grafana.enabled` and `web.enabled` in a values file are not yet reflected in the list of
  workloads (the plan decides them from site mode, as before). Noted as a follow-up.
- A values file that is not a mapping stops the plan (exit 2) rather than being skipped: helm would refuse it too.

## Tests

`tests/plan-values-overrides.test.mjs`: overrides reach storage, totals, requests, image and billing; later files
win and unset keys keep the defaults; no `--values` is unchanged; a list file and a missing file exit 2 with one line.
Three of its four tests fail on main.
