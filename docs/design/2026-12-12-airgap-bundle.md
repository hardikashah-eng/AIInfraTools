# Air-gapped bundle and security review sheet: `aiinfra airgap`

Date: 2026-12-12 · Status: proposed (draft PR) · Area: installer (`bin/`, `deploy/helm/`, `mcp/`)

## Problem

Enterprises and sovereign or regulated neoclouds run inference on clusters with no internet access, and nothing new
gets installed there without a security review. Until now `docs/DEPLOY.md` covered this in one line: mirror the four
images, set three values, and bake the Grafana plugin yourself. That leaves the person to:
- find every image;
- notice that Grafana and the collector don't follow `image.registry`;
- learn that Grafana downloads a plugin at start;
- learn that the chart mounts a volume over `/var/lib/grafana`, which would hide a plugin baked in the usual place;
- write the security answers (ports, egress, RBAC, privileges, stored data) by reading the templates.

## Goal served and the competitive gap

The roadmap's Month 1 calls for "an air-gapped bundle plus a security sheet", next to installer v1.

- NVIDIA GPU Operator's air-gapped guide has you pull, retag and push each image by hand. It finds tags in the NGC
  catalog and fetches `values.yaml` with curl; the page describes no tool that generates the list or the values.
  https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/26.7/install-gpu-operator-air-gapped.html
- NVIDIA's AI Cluster Runtime (AICR) recently added `aicr mirror list`. It produces a recipe's image and chart list
  for Hauler or Zarf, but mirroring stays the user's job and there is no security summary.
  https://docs.nvidia.com/aicr/latest/user-guide/air-gapped-mirroring

The list is becoming table stakes. What wins the review is the list plus a working mirror path, values that leave
nothing reaching out, and a one-page answer for the security team, all derived from the chart so none of it goes stale.

## Goals

- One command, `aiinfra airgap --registry REG [--tag T] [--out DIR]`, that reads the chart and writes:
  - `bundle.json`
  - `mirror.sh` (`pull` and `push`)
  - `values-airgap.yaml`
  - `Dockerfile.grafana`
  - `SECURITY-SHEET.md`
- Every fact in the sheet comes from the chart: images, ClusterRole rules, container ports and egress-related values.
- Tests that fail when the chart drifts from the bundle.
- Read-only and offline: nothing is pulled, pushed or installed. Agents may run it through MCP.

## Non-goals

- Running the mirror. A person reads `mirror.sh` and runs it.
- The single-machine Docker stack (`up.sh vm`) offline. That is a follow-up.
- Vendor operators (GPU Operator, AMD GPU Operator, Gaudi Base Operator). They have their own air-gapped guides; the
  bundle lists dcgm-exporter only as optional.
- Image digests and signatures. Digests are known only after the pull, so the sheet says where to read them.

## Design

- **Reading the chart.** `scalars(values.yaml)` is a small reader that turns block-mapping YAML into dotted-path
  scalars. It skips flow maps and lists, so it needs no YAML dependency (the repo has none).
  - `Chart.yaml` gives the version and appVersion.
  - The templates give ClusterRole rules (`{ apiGroups, resources, verbs }`) and `containerPort`s.
- **Images.**
  - fleetops and web use `image.registry` and the tag: `--tag`, then `image.tag`, then appVersion.
  - Grafana and the collector are full references in values, so they are rewritten under the private registry with
    docker.io's implicit host and `library/` dropped.
  - When `grafana.plugins` is set, Grafana is built from `Dockerfile.grafana`. The plugin goes in `/opt/grafana-plugins`
    with `GF_PATHS_PLUGINS` set, because the chart mounts a volume at `/var/lib/grafana`. It is tagged
    `<grafana tag>-<plugin>-<version>`.
- **Values.** The values file sets only keys the chart has:
  - `image.registry`, `image.tag`, `image.pullPolicy`;
  - `fleetops.egressAllow`;
  - `grafana.image`, `grafana.plugins: ""`;
  - `collector.image`.

  `imagePullSecrets` is left as a comment, because the Secret is the user's to make.
- **Mirror script.** `pull` runs pull, tag (or build), save to `images/<id>.tar`, `helm package`, then `SHA256SUMS`.
  `push` checks the sums first, then loads and pushes. Every reference is single-quoted. The registry is validated
  against a reference grammar, and the tag against Docker's tag grammar.
- **Security sheet.** What runs, ports, egress (chart default and with these values), ClusterRoles, privileges, what is
  stored, and checks to do before installing.
- **Safety of the output.** `--out` must name a new or empty directory, so nothing is overwritten.

```mermaid
flowchart LR
  subgraph chart[deploy/helm/aiinfratools]
    V[values.yaml] --- C[Chart.yaml] --- T[templates/*.yaml]
  end
  chart --> R[readChart: scalars · rbac · ports]
  R --> P[plan: images · values · egress]
  P --> B[bundle.json]
  P --> M[mirror.sh pull / push]
  P --> Y[values-airgap.yaml]
  P --> D[Dockerfile.grafana]
  P --> S[SECURITY-SHEET.md]
  M -->|connected side| TAR[images/*.tar + chart .tgz + SHA256SUMS]
  TAR -->|carried across| REG[(private registry)]
  Y --> H[helm install -f values-airgap.yaml]
  REG --> H
```

## Alternatives considered

- **Emit a Zarf or Hauler manifest.** Both are good mirror tools, and AICR targets them. Neither is installed on most
  enterprise jump hosts, while `docker` and `helm` are. A `--format zarf|hauler` option is a cheap follow-up on the
  same plan object.
- **`helm template` and grep for images.** It is accurate, but it needs helm where the command runs. It is used instead
  as an extra test when helm is present.
- **Hand-written docs.** These go stale, which is what this replaces.

## Testing

`tests/airgap.test.mjs` has 7 tests; the helm test is skipped when helm is absent:

- the scalar reader;
- every template `image:` goes through `ait.image` or a values key, and every `*.image` key is in the bundle;
- every image is mirrored under the registry; the Grafana Dockerfile avoids the mounted volume;
- the values file sets only keys `values.yaml` has;
- the RBAC rule and port counts equal the templates', and all roles are read-only;
- `mirror.sh` passes `bash -n`, and nothing is pushed on the connected side;
- invalid registries and tags are rejected (including quoting attacks);
- `--out` refuses a non-empty directory, and `--json` writes nothing;
- the `TOOLS` and MCP catalog wiring;
- with helm present, `helm template -f values-airgap.yaml` uses only private-registry images.

The root suite, schemas and ESLint all pass.

## Risks and follow-ups

- The values reader is deliberately small. If a future values key it reads moves to a flow map, the test that checks
  every `*.image` key fails loudly.
- The Grafana plugin build needs internet access on the connected side, which is the point of `pull`.
- Follow-ups:
  - `--format zarf|hauler`;
  - the single-machine stack (`up.sh vm --registry`);
  - digests pinned in the values after `push`;
  - an SBOM per image;
  - a PDF of the sheet from the Studio.
