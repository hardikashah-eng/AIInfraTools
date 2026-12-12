# Endpoint picker migration preflight (GIE EPP to llm-d-router v1.0)

The Gateway API Inference Extension (GIE) v1.6.0 moved the Endpoint Picker (EPP), Body-Based Routing and the latency
predictor out of the Kubernetes SIG repo and into the llm-d org
([release notes](https://github.com/kubernetes-sigs/gateway-api-inference-extension/releases/tag/v1.6.0)). The SIG repo
keeps InferencePool (`inference.networking.k8s.io/v1`), the EPP protocol, the conformance tests and a lightweight EPP
(`lwepp`), and accepts no new code for the rest. InferenceObjective, InferenceModelRewrite and the EndpointPickerConfig
API went with the EPP to [llm-d-router](https://github.com/llm-d/llm-d-router). llm-d-router v1.0 then changed things
a fleet only notices after a restart or on a dashboard:

- **Values.** llm-d-router's charts (`llm-d-router-standalone`, `llm-d-router-gateway`) read the router under
  `router.*` and fail to render when the old chart's top-level `inferenceExtension` key is present
  ([llm-d PR #2538](https://github.com/llm-d/llm-d/pull/2538), which also moves tracing to `router.tracing`).
- **The config API.** v1.0 registers EndpointPickerConfig only as `llm-d.ai/v1` and `llm-d.ai/v1alpha1`. A config still
  on `inference.networking.x-k8s.io/v1alpha1` crash-loops the EPP with `no kind "EndpointPickerConfig" is registered`
  ([kaito-project/production-stack#287](https://github.com/kaito-project/production-stack/pull/287)).
- **RBAC.** InferenceObjectives and InferenceModelRewrites are read under `llm-d.ai`; a role that grants them only
  under `inference.networking.x-k8s.io` makes the EPP's list and watch calls fail (same PR).
- **Images.** llm-d v0.8.0 renamed `ghcr.io/llm-d/llm-d-inference-scheduler` to
  `ghcr.io/llm-d/llm-d-router-endpoint-picker` and `llm-d-routing-sidecar` to `llm-d-router-disagg-sidecar`, and removed
  the old package ([llm-d artifacts](https://llm-d.ai/docs/api-reference/artifacts)): bumping only the tag pulls nothing.
- **Metrics.** v1.0 no longer exports the `inference_extension_*`, `inference_objective_*` and `inference_pool_*`
  series. Two have a stated replacement with the same labels: `inference_extension_scheduler_attempts_total` →
  `llm_d_epp_scheduler_attempts_total` and `inference_objective_request_total` → `llm_d_epp_request_total`
  (production-stack#287). Panels on the others go blank and alerts on them never fire.
- **Flags.** KServe v0.21.0's migration notes move the EPP's `--model-server-metrics-*` flags into the
  `metrics-data-source` plugin (for llm-d-router v0.10.0 and later), and replace the disaggregation sidecar's
  `--decoder-use-tls` / `--prefiller-use-tls` with `--enable-tls=decoder|prefiller` (disagg-sidecar 0.8.0 and later)
  ([KServe v0.21.0](https://github.com/kserve/kserve/releases/tag/v0.21.0)).

This command reads what the fleet already has and reports each of these, with its source, before the move. It can
also write the old chart's values rewritten for the new charts.

```bash
aiinfra inference router-preflight --profile values.yaml \
  --profile <(kubectl get deploy,cm,inferencepools,inferenceobjectives,roles,clusterroles -n llm -o yaml) \
  --profile epp-dashboard.json --profile epp-alerts.yaml --values-out llm-d-router-values.yaml
```

The examples ([router-values.yaml](../examples/router-values.yaml),
[router-manifests.yaml](../examples/router-manifests.yaml), [router-alerts.yaml](../examples/router-alerts.yaml)) are
an install of the old chart, what its cluster still carries and three EPP alerts: blocked 10 times, with 4 warnings.

## Inputs

`--profile FILE`, repeatable (`-` reads stdin once): YAML (several documents), JSON, or a `kubectl` List. Each document
is read as one of:

| document | what is checked |
|---|---|
| Helm values (no `kind`) | the old chart's top-level `inferenceExtension`, `inferencePool`, `inferenceObjectives`, `experimentalHttpRoute`; `inferenceExtension.tracing`; images under `image` (`hub`/`registry` + `name`, or `repository`, + `tag`); EndpointPickerConfigs embedded in any string |
| EndpointPickerConfig, or a ConfigMap or any value holding one (several per string, `---` separated) | its `apiVersion` |
| any workload (Deployment, StatefulSet, Pod…) | container images; EPP flags `--model-server-metrics-port`, `-scheme`, `-path` (only on an EPP container: its image, `--pool-name`, or `--config-file` with `--grpc-port`); sidecar `--decoder-use-tls`, `--prefiller-use-tls` |
| InferenceObjective, InferenceModelRewrite | still under `inference.networking.x-k8s.io` |
| InferencePool | still on the alpha API (`inference.networking.x-k8s.io`, `spec.extensionRef`) |
| Role, ClusterRole | `inferenceobjectives` / `inferencemodelrewrites` (or `*`) granted under the old group and not under `llm-d.ai` |
| Grafana dashboard (JSON, or the API's `{dashboard: …}`), Prometheus rule file, PrometheusRule | every panel query (nested rows too) and template variable, every rule `expr`, for the three old metric families |

## Findings

| id | severity | meaning |
|---|---|---|
| `epp-config-apiversion` | error (warning when missing) | EndpointPickerConfig not under `llm-d.ai`: the EPP crash-loops |
| `legacy-values-keys` | error (warning without `inferenceExtension`) | old chart values: the new charts refuse to render, or ignore the keys |
| `tracing-values-key` | warning | tracing under `inferenceExtension.tracing`: EPP traces stop |
| `epp-image-renamed`, `sidecar-image-renamed` | error | the old package names are gone |
| `gie-epp-image` | warning | the GIE EPP image: frozen in the SIG repo |
| `objective-api-group` | error | an InferenceObjective / InferenceModelRewrite the new EPP doesn't read |
| `rbac-api-group` | error | the EPP's role misses the `llm-d.ai` group |
| `inferencepool-alpha` | warning | an InferencePool on the pre-GA API |
| `epp-metrics-renamed` | error in rules, warning on dashboards | a query on a series v1.0 no longer exports, with the replacement where one is documented (a histogram's `_bucket`, `_sum`, `_count` suffix is kept) |
| `epp-metrics-flags`, `sidecar-tls-flags` | warning | flags KServe's migration moves or replaces |

`--fail` exits 3 when any error is found; input problems exit 2. JSON output (`--json`) has `kind:
aiinfra.inference.router-preflight`, so `fleetops query` imports the findings with the other preflights.

## The values rewrite

`--values-out FILE` writes the one values file that has old chart keys, rewritten:

| old | new |
|---|---|
| `inferenceExtension.tracing`, `.monitoring`, `.latencyPredictor` | `router.tracing`, `router.monitoring`, `router.latencyPredictor` |
| the rest of `inferenceExtension.*` | `router.epp.*` |
| `inferencePool.modelServers` | `router.modelServers` |
| the rest of `inferencePool.*` | `router.inferencePool.*` |
| `inferenceObjectives` | `router.inferenceObjectives` |
| `experimentalHttpRoute` | `httpRoute` (the gateway chart only) |
| `router.epp.image` name or repository `llm-d-inference-scheduler` | `llm-d-router-endpoint-picker` (keep a tag the new repository publishes) |

Keys already under `router.*` are kept and merged. The mapping comes from llm-d PR #2538 and the chart README as
[summarized here](https://www.matthewswong.com/en/blog/gateway-api-inference-extension-epp-moves-to-llm-d/); keys
below the top level keep their names. It is a proposal: run `helm template` with the old chart and values and the
new chart and the rewrite, and diff the two before you use it.

## Limits

- Static: it does not render the charts, install anything or read a cluster.
- Only the known changes above. Not every renamed metric has a documented replacement; for the rest it says so and
  points at the EPP's `/metrics` (and `gpu-health metrics-lint --scrape` to confirm a query against it).
- The two flag changes and the RBAC and metric changes come from downstream migration notes (KServe v0.21.0,
  production-stack#287) rather than llm-d-router's own changelog; their source is on each finding.
- production-stack#287 also had to set the router's request parsers (`openai`, `anthropic`, `vllmhttp`) so that unknown
  paths are not passed through to model-server pods. Where that setting lives depends on the chart version, so it is
  not checked; review it during the move.
