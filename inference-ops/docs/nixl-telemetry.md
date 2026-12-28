# NIXL telemetry

NIXL moves the KV cache between prefill and decode: vLLM's `NixlConnector`, SGLang's and Dynamo's NIXL transfer
backends, and TensorRT-LLM's transceiver from 1.4. When a disaggregated model gets slow, the first question is whether
the transfer between the two roles is the problem, and NIXL's agents can answer it: they count bytes and requests
each way (`agent_tx_bytes`, `agent_rx_bytes`, `agent_tx_requests_num`, `agent_rx_requests_num`), time each transfer
and its post (`agent_xfer_time`, `agent_xfer_post_time`), track registered memory, and count the telemetry events they
dropped (`agent_telemetry_events_dropped`).

They do that only when telemetry is turned on, with environment variables, and only to the exporter those select
([NIXL Telemetry Guide](https://docs.nvidia.com/nixl/user-guide/telemetry-guide)):

| Variable | Default | What it does |
|---|---|---|
| `NIXL_TELEMETRY_ENABLE` | false | On for `y`, `yes`, `on`, `true`, `enable` or `1`, in any case |
| `NIXL_TELEMETRY_EXPORTER` | | `prometheus` loads the Prometheus exporter (experimental, beta) |
| `NIXL_TELEMETRY_DIR` | | The shared-memory exporter's directory; when set, that exporter is the default |
| `NIXL_TELEMETRY_PROMETHEUS_PORT` | 9090 | Where the Prometheus exporter serves `/metrics` |
| `NIXL_TELEMETRY_PROMETHEUS_LOCAL` | false | false binds 0.0.0.0; true binds 127.0.0.1 |
| `NIXL_TELEMETRY_ENABLED_METRICS` | all | A comma-separated fnmatch allowlist of event names |
| `NIXL_TELEMETRY_BUFFER_SIZE` | 4096 | Events held in the buffer |
| `NIXL_TELEMETRY_RUN_INTERVAL` | 100 | How often the exporter runs, in milliseconds |

None of it fails loudly. `NIXL_TELEMETRY_ENABLE=enabled` leaves telemetry off. An exporter set without
`NIXL_TELEMETRY_ENABLE` exports nothing. The Prometheus exporter's default port, 9090, is a common port for sidecars,
and containers in a pod share one network namespace. With `NIXL_TELEMETRY_PROMETHEUS_LOCAL` on, the exporter binds
127.0.0.1, where Prometheus cannot reach it; with it off (the default), anything on the pod network can. And in a
prefill/decode pair, one role can report while the other stays dark.

`aiinfra inference nixl-telemetry` reads the manifests a fleet already has and answers, per container: is NIXL
telemetry on, which exporter does it use, where does it listen, what scrapes it, and what else can reach it. It never
starts or contacts anything.

```bash
aiinfra inference nixl-telemetry --profile <(kubectl get deploy,sts,ds,lws,pods,svc,servicemonitors,podmonitors -n inference -o yaml)
aiinfra inference nixl-telemetry --profile prefill.yaml --profile decode.yaml --profile monitors.yaml --fail --json
```

The example ([examples/nixl-fleet.yaml](../examples/nixl-fleet.yaml), run by
[examples/nixl-telemetry.sh](../examples/nixl-telemetry.sh)) is one model served disaggregated with vLLM's
`NixlConnector`, a second model behind a PodMonitor, and an SGLang decode pool on the NIXL transfer backend. It has
three errors (an exporter on 9090 beside a sidecar on 9090, `NIXL_TELEMETRY_ENABLE=enabled` on decode, a PodMonitor
scraping an exporter bound to 127.0.0.1), three warnings and three info findings.

## Inputs

`--profile FILE`, repeatable (`-` reads stdin once). Each file is YAML (several documents) or JSON, a single manifest
or a `kubectl` List:

- **Workloads** of any kind (Deployment, StatefulSet, DaemonSet, Job, Pod, LeaderWorkerSet leader and worker
  templates, llm-d DisaggregatedSet roles). A container is checked when it moves KV over NIXL or sets any
  `NIXL_TELEMETRY_*` variable. It moves KV over NIXL when a JSON argument (vLLM `--kv-transfer-config`, also nested
  inside a `MultiConnector`) names a `kv_connector` containing `Nixl`, when a flag whose name contains
  `transfer-backend` or `connector` is set to `nixl` (SGLang `--disaggregation-transfer-backend nixl`), or when it sets
  `NIXL_*` variables of its own. Native sidecars (init containers with `restartPolicy: Always`) count as containers of
  the pod.
- **Roles and groups.** The role is the DisaggregatedSet role, else the `llm-d.ai/role` label, else the vLLM
  `kv_role` (`kv_producer` is prefill, `kv_consumer` decode) or SGLang `--disaggregation-mode`. The group is the
  DisaggregatedSet, else the `llm-d.ai/model` label, else the served model.
- **Scrapes.** `prometheus.io/scrape: "true"` with `prometheus.io/port` on the exporter's port; a PodMonitor whose
  `selector.matchLabels` picks the pod and whose endpoint names the port (`port`), its number (`targetPort`) or
  `portNumber`; a ServiceMonitor whose selector picks a Service that selects the pod and forwards to the port.
- Other documents are ignored. A file with no NIXL container is not an error: the command says there is nothing to
  check and exits 0.

## Findings

| Id | Severity | When |
|---|---|---|
| `enable-invalid` | error | `NIXL_TELEMETRY_ENABLE` is set to a value that is not one of the accepted ones (`enabled`, `True1`): telemetry stays off |
| `bad-number` | error | `NIXL_TELEMETRY_BUFFER_SIZE` or `NIXL_TELEMETRY_RUN_INTERVAL` is not a whole number above 0, or `NIXL_TELEMETRY_PROMETHEUS_PORT` is not 1–65535 |
| `port-collision` | error | The Prometheus exporter's port is another container's declared port, a `--port`/`--metrics-port` flag in the pod, or a second NIXL exporter's port in the same pod |
| `local-but-scraped` | error | `NIXL_TELEMETRY_PROMETHEUS_LOCAL` binds 127.0.0.1 while a monitor or annotation scrapes the port: the scrape cannot connect |
| `configured-not-enabled` | warning | Other `NIXL_TELEMETRY_*` settings are present but telemetry is off |
| `unknown-exporter` | warning | `NIXL_TELEMETRY_EXPORTER` is a value the guide does not document |
| `port-not-declared` | warning | The exporter's port is not among the container's `ports` |
| `not-scraped` | warning | The Prometheus exporter listens on every interface and nothing given scrapes it |
| `metrics-filter-empty` | warning | No pattern in `NIXL_TELEMETRY_ENABLED_METRICS` matches a documented event (backend-specific names are not documented, so one may still match) |
| `telemetry-asymmetric` | warning | In one group, telemetry is on for one role (prefill or decode) and off for the other |
| `telemetry-off` | info | The container moves KV over NIXL and telemetry is off (the default) |
| `telemetry-unknown` | info | `NIXL_TELEMETRY_ENABLE` comes from a Secret or ConfigMap, or the container takes `envFrom`: reported as unknown, never off |
| `no-exporter` | info | Telemetry is on with neither `NIXL_TELEMETRY_EXPORTER` nor `NIXL_TELEMETRY_DIR` |
| `two-exporters` | info | Both are set; only one exporter plugin runs per agent |
| `local-only` | info | The exporter binds 127.0.0.1 and nothing scrapes it |
| `exposed-all-interfaces` | info | The exporter binds 0.0.0.0 (the default): restrict the port with a NetworkPolicy |
| `metrics-filter-drops` | info | The allowlist leaves out `agent_telemetry_events_dropped` |

## Output

`verdict` is `errors`, `warnings`, `ok`, or `no_nixl_workloads`; `blocking` counts errors. `agents[]` lists each
container checked: `name` (workload, role or template part, container), `kind`, `namespace`, `role`, `group`,
`image`, `nixl` (why it counts as a NIXL agent), `telemetry` (`enabled`: `on`, `off`, `invalid` or `unknown`;
`exporter`: `prometheus`, `shared-memory`, `none`, `unknown` or `unknown:<value>`; `port` and `bind` when a Prometheus
exporter would listen; `dir`; `metrics`), and `scrapedBy`. `documents[]` lists the Services and monitors read. Each
finding has `id`, `component`, `severity`, `setting`, `message`, `advice` and `source`. `--json` kind is
`aiinfra.inference.nixl-telemetry`. `--fail` exits 3 on an error. Wrong arguments and unreadable YAML or JSON exit 2;
a missing file exits 1.

## Limits

- It reads settings, not what the agents export. The guide names the telemetry events but not the Prometheus series
  its exporter writes, so the check never names a series, and it does not lint dashboards.
- Values that come from a Secret, a ConfigMap reference or `envFrom` are unknown. Give the ConfigMap's values as
  `env` in a copy of the manifest to check them.
- `NIXL_TELEMETRY_PROMETHEUS_LOCAL` is read with the same values as `NIXL_TELEMETRY_ENABLE`; the guide gives it as a
  boolean without listing its accepted values.
- With both `NIXL_TELEMETRY_EXPORTER` and `NIXL_TELEMETRY_DIR` set, the named exporter is assumed to win, because the
  guide says the directory selects the shared-memory exporter "by default". What an agent does with telemetry on and
  no exporter is not documented; the finding is info.
- An engine with several NIXL agents in one pod (one per worker process) may need one port per agent; the guide does
  not say how the Prometheus exporter handles that, so it is not checked.
- Monitor candidates must match namespace, labels and ports; default is the monitor namespace, and explicit `namespaceSelector` can expand it. Services must share the workload namespace. Omitted namespaces assume a shared deployment context when both are omitted; mixed unspecified and explicit namespaces are uncertain. Actual Prometheus monitor selection and successful scrapes are unknown.
- NIXL versions are not checked (vLLM's NIXL connector needs NIXL 1.5 or newer from vLLM 0.33): the NIXL version is
  not visible in a manifest.
- Validated on fixtures written from the NIXL Telemetry Guide and the Kubernetes and Prometheus Operator schemas, not
  on a live cluster.
