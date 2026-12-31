# Metrics lint

When an exporter upgrade renames a metric or a label, nothing reports an error. Grafana draws an empty panel, a
`label_values()` variable has no values, and a Prometheus alert on the old name never fires again; an `absent()` alert
on it fires all the time. dcgm-exporter 4.9 and 4.10 and NVIDIA Dynamo renamed or deprecated metrics that GPU and
serving dashboards use, and the OpenTelemetry GenAI semantic conventions replaced the token-usage histogram that
every gateway and agent "tokens per second" panel reads. AMD's device-metrics-exporter renamed 17 XGMI, PCIe and
thermal-violation series in v1.4.0, and since v1.5.4 stops exporting some series in high-resolution mode. `metrics-lint` reads the dashboards and rule files you
already have and finds the queries these renames break, before or after the upgrade.

```bash
node tools/gpu-health.mjs metrics-lint dcgm-dashboard.json gpu-alerts.yaml                      # against the rename map only
node tools/gpu-health.mjs metrics-lint dashboards/*.json rules/*.yaml \
     --scrape dcgm.prom,dynamo.prom --fail                                                     # and against what the exporters export
node tools/gpu-health.mjs metrics-lint dashboards/*.json --scrape dcgm.prom --json             # findings as one JSON object
```

It is read-only: it never writes the dashboards or the rules. It is also reachable over MCP through `run_command`.

## Inputs

| Input | What is read |
|---|---|
| Grafana dashboard JSON | `panels[].targets[].expr`, panels nested in rows (`panels[].panels`), the pre-Grafana-5 `rows[].panels`, `templating.list[]` query variables (`query` as a string or `{query}`, and `definition`), `annotations.list[].expr`, and `{{label}}` in `legendFormat`. The Grafana API's `{ "dashboard": {…}, "meta": {…} }` is unwrapped. |
| Prometheus rule file | `groups[].rules[].expr`, with `alert` or `record` |
| PrometheusRule object | `spec.groups`, in YAML with several documents (`---`) or a `kind: List` |
| `--scrape F[,F]` (may repeat) | Prometheus text exposition: the `/metrics` output of the exporters you run (dcgm-exporter, Dynamo, vLLM…), saved with `curl -s http://node:9400/metrics > dcgm.prom` |

Grafana templating functions are understood: `label_values(metric, label)`, `label_values(label)`,
`query_result(expr)`; `metrics()` and `label_names()` are skipped. A file that is neither a dashboard nor a rule file
is a usage error (exit 2); a `/metrics` file given as FILE is pointed at `--scrape`.

## How queries are read

A PromQL lexer and a single pass with a stack of open brackets (`src/promql.mjs`). A name is a metric unless it is a
function or aggregation (followed by `(`, or `sum by (…)`), a keyword (`by`, `without`, `on`, `ignoring`,
`group_left`, `group_right`, `bool`, `and`, `or`, `unless`, `offset`, `inf`, `nan`), a label name (in `{…}`, in
`by/without/on/ignoring/group_left/group_right (…)`, or a label argument of `label_replace`, `label_join`,
`sort_by_label`), or inside a string, a range or subquery `[5m:1m]`, a duration or a number. `{__name__="x"}` and
`{__name__=~"a|b"}` (plain alternatives only) name metrics, as does a quoted name in braces (`{"otel.name"}`).
Grafana variables (`$var`, `${var}`, `[[var]]`) are skipped; a name glued to one (`vllm:${metric}`) is dynamic and not
checked. Histogram and counter suffixes stay on the name: a query on `x_bucket` matches a scrape that exports
`x_bucket` or declares `# TYPE x histogram`.

## Rules

| Rule | Severity | When |
|---|---|---|
| `renamed` | **error** with a scrape that exports the new name and not the old: the panel is blank, the alert can never fire (an `absent()` alert fires all the time) | a metric or label in the rename map below |
| | **warning** without a scrape, or when the scrapes export neither name: it breaks on upgrade | |
| | **info** when a scrape still exports the old name: it works today; migrate | |
| `unit-change` | **error**, only with a scrape that has the new unit-bearing field and not the old one | `DCGM_FI_DEV_GPU_UTIL` (percent) where only `DCGM_FI_DEV_GPU_UTIL_RATIO` (0–1) is exported: thresholds ÷ 100. `DCGM_FI_DEV_FB_USED` (MiB) where only `DCGM_FI_DEV_FB_USED_BYTES` is: thresholds × 1048576. The suggestion converts the query's threshold. |
| `ratio-threshold` | **error** | a metric ending in `_ratio` compared with a number above 1 (`DCGM_FI_DEV_GPU_UTIL_RATIO > 80`): a percent threshold on a 0–1 ratio never holds (`>`) or always holds (`<`) |
| | **warning** | a metric ending in `_bytes` compared with a number between 1 and 1048576: that looks like MiB |
| `conditional` | **error** with a scrape that covers the exporter and lacks the series: the panel is blank, the alert can never fire, and the condition is the likely reason (replaces `absent`) | a series or label that is not renamed but goes blank in some configurations: AMD device-metrics-exporter's high-resolution mode, fields a newer AMD driver deprecates (see [Conditional series](#conditional-series-amd-device-metrics-exporter)) |
| | **info** when a scrape exports it (it works today), for high-resolution mode without a scrape (a setting most fleets leave off), for labels (a scrape can't tell), and always for ECC totals (exported, with a known issue) | |
| | **warning** without a scrape for a driver deprecation (an ordinary driver upgrade brings it) | |
| `absent` | **error**, only with a scrape | a metric no scrape exports, for an exporter a scrape covers: the panel is blank, the alert can never fire. The suggestion is the nearest exported name (with or without `_total`, `:`↔`_`, the rename map, or at most 3 edits). |
| `metric-type` | **error** | with a scrape, a dcgm-exporter NVLink series the scrape declares a gauge, read with `rate()`, `irate()`, `increase()` or `resets()`: dcgm-exporter 4.6.0-4.8.3 moved NVLink bandwidth metrics from counters to gauges ([#658](https://docs.nvidia.com/datacenter/dcgm/latest/release-notes/dcgm-exporter.html)), so a panel or alert written for the counters reads garbage |
| | **warning** | the scrapes disagree on a series' type (one declares it a counter, another a gauge: two exporter versions in the fleet), read with a function for either; or `delta()`, `idelta()`, `deriv()` or `predict_linear()` on a series declared a counter: a reset shows as a large negative change |
| | **info** | `rate()`, `irate()`, `increase()` or `resets()` on a series declared a gauge whose name doesn't say it only grows. Not flagged at all when the name ends like a count (`_total`, `_count`, `_errors`, `_counter`, `_replays`, `_violations`, `_accumulated`…): exporters often type those gauges, and `increase()` over them is the usual idiom |
| `label-value` | **error** with a scrape that carries the label only in its new form: the matcher selects nothing (or, for `!=`, stops excluding) | a matcher on a label value an upstream release rewrites while the label keeps its name (see [Label values](#label-values)) |
| | **info** when a scrape still carries the old form (it works today), and without a scrape for a change the ledger lists as upcoming | |
| | **warning** without a scrape for a change that has shipped | |

Comparisons are checked only where the metric reaches the comparison unchanged: arithmetic (`* 100`), a variable, or
a function that changes the unit (`rate`, `count`, `histogram_quantile`…) puts the threshold on something else and
skips the check. `avg`, `min`, `max`, `*_over_time`, `topk`, `clamp`… keep the unit. A `sum` keeps the unit but not the
0–1 range (a per-pod sum of ratios can exceed 1), so it skips the ratio check and keeps the bytes check.
`dynamo_tokio_worker_busy_ratio` is 0–1000 by design and is not checked as a ratio.

What `absent` exempts:

- metrics only used inside `absent()` or `absent_over_time()`: those are meant to fire when the metric is missing;
- outputs of recording rules (`record:`) in any rule file given;
- metrics from exporters no scrape covers. Coverage is by name prefix (`DCGM`, `dynamo`, `trtllm`, `vllm`… : the text
  before the first `:` or `_`). A dashboard that also reads `kube_pod_info` isn't flagged when only a dcgm-exporter scrape
  is given; those names are listed as `unchecked`. Runtime prefixes every exporter has (`process`, `go`, `python`,
  `promhttp`, `http`, `net`, `scrape`, `up`) never establish coverage.

`metric-type` follows Prometheus' own rule for its functions: `rate`, `irate` and `increase` "should only be used with
counters", `delta`, `idelta`, `deriv` and `predict_linear` "should only be used with gauges"
([functions](https://prometheus.io/docs/prometheus/latest/querying/functions/)). The type is what the scrape's
`# TYPE` line declares for the series' family (`x_total` is counter `x`'s); untyped series, histograms and recording
rule outputs are not checked, and without a scrape there is nothing to check. Only the innermost function a metric is
read by counts: `sum(rate(x[5m]))` is `rate`, and `rate(sum(x)[5m:])` is `sum`.

A rename finding that already explains a missing metric (error or info) is not repeated as `absent`. When the scrapes
export neither name, both are reported: the panel is blank today, and the rename says what it should become.

## Label values

Some releases keep a label's name and rewrite its values. A renamed-label check passes, and a matcher on the old value
quietly selects nothing. `label-value` reads each matcher's operator and value:

| Label | Old form | New form | Release | Source |
|---|---|---|---|---|
| `service` | `kv_dc_relay` | `pool_relay` | NVIDIA Dynamo v1.7.0: the KV DC Relay is renamed Pool Relay with no aliases | [ledger](https://docs.nvidia.com/dynamo/reference/releases/deprecations), [#17215](https://github.com/ai-dynamo/dynamo/pull/17215) |
| `worker_id`, `router_worker_id`, `router_id` | decimal (`123`) | lowercase hex (`7b`) | NVIDIA Dynamo v1.9.0, listed as Upcoming in the ledger | [ledger](https://docs.nvidia.com/dynamo/reference/releases/deprecations), [#19460](https://github.com/ai-dynamo/dynamo/pull/19460) |

- An ID from 0 to 9 reads the same in both forms and is not flagged. A list of IDs (`=~"12|34"`) is flagged when one of
  them changes, and the suggestion converts each.
- `=~"[0-9]+"` (or `\d+`) still matches hex IDs that happen to have no letter, so the finding says it drops part of the
  fleet, not all of it; the suggestion widens the class to `[0-9a-f]`.
- `!=` and `!~` stop excluding: the series they were meant to leave out come back in.
- Without a scrape the suggestion also gives a matcher that covers both forms while old and new emitters run side by
  side. With a scrape, the values it carries for these labels decide the severity.
- Variables in a value (`worker_id=~"$worker"`) are not read: what they expand to depends on the dashboard.

## Output

Text, grouped by file: severity, rule, where (`panel "Title" (row "Row")`, `variable $name`, `annotation "Name"`,
`alert Name (group g)`, `record name (group g)`), the metric or label, the message, the fix, the expression and the
source. `--json` prints one object:

```json
{
 "summary": { "files": 4, "queries": 29, "metrics": 22, "scrapes": 2, "errors": 18, "warnings": 1, "infos": 0, "unchecked": 1 },
 "findings": [{ "file": "…", "where": "panel \"PCIe TX\" (row \"Interconnect\")", "kind": "panel", "expr": "…",
                "metric": "DCGM_FI_PROF_PCIE_TX_BYTES", "label": null, "rule": "renamed", "severity": "error",
                "message": "…", "suggestion": "replace … with …", "source": "https://…" }],
 "files": [{ "file": "…", "type": "grafana", "queries": 12, "records": 0 }],
 "scrapes": [{ "file": "…", "series": 10, "families": 10, "prefixes": ["DCGM"] }],
 "unchecked": ["kube_pod_info"]
}
```

`--fail` exits 3 when there is any error (for CI on a dashboards repository); usage errors exit 2.

## The rename map

Only renames verified against the upstream release notes or docs are listed (`src/metric-renames.mjs`, one source
per entry). `same` means the replacement carries the same value: swap the name, and while old and new exporters run
side by side, `(new or old)` covers both. `changed` means the replacement measures something different: the
suggestion gives the rewrite.

| Old | New | Meaning | Source |
|---|---|---|---|
| `DCGM_FI_PROF_PCIE_TX_BYTES` | `DCGM_FI_PROF_PCIE_TX_BYTES_PER_SECOND` | same (bytes/s) | [dcgm-exporter 4.10.0](https://newreleases.io/project/github/NVIDIA/dcgm-exporter/release/4.10.0) |
| `DCGM_FI_PROF_PCIE_RX_BYTES` | `DCGM_FI_PROF_PCIE_RX_BYTES_PER_SECOND` | same (bytes/s) | dcgm-exporter 4.10.0 |
| `DCGM_FI_PROF_NVLINK_TX_BYTES` | `DCGM_FI_PROF_NVLINK_TX_BYTES_PER_SECOND` | same (bytes/s) | dcgm-exporter 4.10.0 |
| `DCGM_FI_PROF_NVLINK_RX_BYTES` | `DCGM_FI_PROF_NVLINK_RX_BYTES_PER_SECOND` | same (bytes/s) | dcgm-exporter 4.10.0 |
| label `DCGM_FI_DRIVER_VERSION` | label `DCGM_FI_SYSTEM_DRIVER_VERSION` | same; on every series | [dcgm-exporter 4.9.0](https://newreleases.io/project/github/NVIDIA/dcgm-exporter/release/4.9.0) |
| label `Hostname` | label `hostname` | same; on every series (PromQL label names are case-sensitive) | [dcgm-exporter 4.6.0-4.8.3](https://docs.nvidia.com/datacenter/dcgm/latest/release-notes/dcgm-exporter.html) (PR #655) |
| `dynamo_frontend_inflight_requests` | `dynamo_frontend_active_requests` | same (gauge) | [Dynamo metrics catalog](https://docs.nvidia.com/dynamo/dev/reference/observability/metrics-catalog) |
| `dynamo_frontend_disconnected_clients` | `dynamo_frontend_model_cancellation_total` | changed: an unlabeled gauge became a counter by endpoint and request type; `sum(…)` gives the old value | Dynamo metrics catalog |
| `dynamo_frontend_event_loop_stall_total` | `dynamo_frontend_event_loop_delay_seconds` | changed: a counter of delays over 5 ms became a histogram of delays for a 10 ms timer | Dynamo metrics catalog |
| `dynamo_tokio_worker_busy_ratio` | `dynamo_tokio_worker_mean_poll_time_ns` | changed: poll time rescaled to 0–1000 became nanoseconds | Dynamo metrics catalog |
| `trtllm_kv_transfer_success_total` | `trtllm_kv_transfer_bytes_count` | same: the `_count` of the `trtllm_kv_transfer_bytes` histogram has the old counter's value | Dynamo metrics catalog |

### dcgm-exporter's node label

dcgm-exporter 4.6.0-4.8.3 lists "Rename the `Hostname` label to `hostname`" (PR #655) and says nothing about keeping
the old spelling. Grafana dashboards written against older exporters group and filter GPUs by `Hostname`, and PromQL
label names are case-sensitive, so those panels and the variables that list nodes come up empty. A scrape config that
sets `Hostname` itself, from the node name (as this repo's Helm collector does), still carries it: only the exporter's
own label moves. That is why the scrape decides: **error** when it carries `hostname` and not `Hostname`, **info**
when it still carries `Hostname`, **warning** with no scrape.

### Kubernetes attributes: OpenTelemetry semantic conventions v1.46.0

[Semantic conventions v1.46.0](https://github.com/open-telemetry/semantic-conventions/releases) (14 December 2026)
renames two groups of Kubernetes attributes that inference dashboards use:

- **Pod volumes** (breaking change, PR #4156): `k8s.volume.name` and `k8s.volume.type` describe an entry of a Pod's
  spec volumes, so they become `k8s.pod.volume.name` and `k8s.pod.volume.type`. The `k8s.pod.volume.*` metrics
  (available, capacity, usage, inode.count, inode.used, inode.free) carry the new names. These are the panels that
  watch model-weight caches and PVCs fill. The release also deprecates the `local` member of `k8s.pod.volume.type`, in
  favor of `k8s.persistentvolume.type`.
- **Autoscalers** (deprecation, PR #1755): `k8s.hpa.scaletargetref.kind`, `.name` and `.api_version` become
  `k8s.hpa.scale_target_ref.*`. Panels that join an autoscaler to the engine Deployment it scales match on these.

The old attributes are deprecated, not removed, so emitters may carry either while they move. The map holds the names
as Prometheus stores OTLP attributes promoted to labels (dots to underscores); they are only labels where resource or
metric attributes are promoted (or joined through `target_info`). The messages say the panel comes up empty once the
instrumentation or Collector moves to v1.46.0, not once "the exporter is upgraded". Severity follows the scrape as for
any label rename.

| Old label | New label | Source |
|---|---|---|
| `k8s_volume_name` | `k8s_pod_volume_name` | v1.46.0, PR #4156 (breaking) |
| `k8s_volume_type` | `k8s_pod_volume_type` | v1.46.0, PR #4156 (breaking) |
| `k8s_hpa_scaletargetref_kind` | `k8s_hpa_scale_target_ref_kind` | v1.46.0, PR #1755 (deprecation) |
| `k8s_hpa_scaletargetref_name` | `k8s_hpa_scale_target_ref_name` | v1.46.0, PR #1755 (deprecation) |
| `k8s_hpa_scaletargetref_api_version` | `k8s_hpa_scale_target_ref_api_version` | v1.46.0, PR #1755 (deprecation) |

Not in the map: the dotted spellings Prometheus 3 keeps without escaping (`{"k8s.volume.name"="…"}`), because quoted
label names in matchers are not read as labels yet; and any metric renames, because the release notes give the
attribute change, not a metric rename.

### OpenTelemetry GenAI token metrics

[semantic-conventions-genai PR #374](https://github.com/open-telemetry/semantic-conventions-genai/pull/374) (merged
22 September 2026, in the repository's first standalone release, v0.1.0, 21 November 2026) removes the
operation-agnostic `gen_ai.client.token.usage` histogram and the `gen_ai.token.type` attribute it required. In their
place: monotonic counters broken down by `gen_ai.token.modality` (`gen_ai.client.inference.usage.input_tokens`,
`.output_tokens`, `.cache_read.input_tokens`, `.cache_write.input_tokens`, `.reasoning.output_tokens`) and
per-operation histograms (`gen_ai.client.inference.operation.input_tokens`, `.output_tokens`; embeddings get
`gen_ai.client.embeddings.operation.input_tokens`). Instrumentations move at different times
([opentelemetry-python-genai issue #1176](https://github.com/open-telemetry/opentelemetry-python-genai/issues/1176),
opened 4 December 2026, says its util package does not emit the new metrics yet), so a fleet runs both for a while.

The names below are as Prometheus stores OTLP metrics by default (dots to underscores, the `{token}` unit annotation
dropped, `_bucket`/`_sum`/`_count` on histograms, `_total` on counters). The same names with the dots kept, as
Prometheus 3 stores them without escaping (`{"gen_ai.client.token.usage_sum"}`), are in the map too. All three are
`changed`: the replacement is chosen by the query's `gen_ai_token_type` matcher.

| Old | `gen_ai_token_type="input"` | `="output"` | no matcher, a regex, or `by (gen_ai_token_type)` |
|---|---|---|---|
| `gen_ai_client_token_usage_sum` | `gen_ai_client_inference_usage_input_tokens_total` | `gen_ai_client_inference_usage_output_tokens_total` | one query per counter, or their sum |
| `gen_ai_client_token_usage_count` | `gen_ai_client_inference_operation_input_tokens_count` | `gen_ai_client_inference_operation_output_tokens_count` | the old count had one observation per operation and token type; count operations once with either |
| `gen_ai_client_token_usage_bucket` | `gen_ai_client_inference_operation_input_tokens_bucket` | `gen_ai_client_inference_operation_output_tokens_bucket` | a quantile over both types mixed them: pick one |
| label `gen_ai_token_type` | removed: the type is in the metric name; `gen_ai_token_modality` is the new breakdown | | |

A removed label is an **error** when a scrape exports the replacement metrics and not the label, **info** when a
scrape still carries it, and a **warning** otherwise. With scrapes from emitters on both conventions the findings are
**info**, and the message says what that means: a panel on either name alone undercounts the fleet until every
emitter has moved, so add the two.

### AMD device-metrics-exporter

[v1.4.0's release notes](https://instinct.docs.amd.com/projects/device-metrics-exporter/en/latest/releasenotes.html)
("Issues Fixed") "fixed metric naming discrepancies between config field and exported field" and list 17 Prometheus
names that change. All 17 are in the map, exactly as the table gives them: no other XGMI neighbor or counter is
inferred from the pattern (the table has no neighbor 1 request row and no neighbor 2–5 NOP, request, response or
beats rows). The notes don't say whether the old names are still exported or whether the values change; they are
mapped as `same`, a naming fix.

| Old | New |
|---|---|
| `xgmi_neighbor_0_nop_tx`, `xgmi_neighbor_1_nop_tx` | `gpu_xgmi_nbr_0_nop_tx`, `gpu_xgmi_nbr_1_nop_tx` |
| `xgmi_neighbor_0_request_tx` | `gpu_xgmi_nbr_0_req_tx` |
| `xgmi_neighbor_0_response_tx`, `xgmi_neighbor_1_response_tx` | `gpu_xgmi_nbr_0_resp_tx`, `gpu_xgmi_nbr_1_resp_tx` |
| `xgmi_neighbor_0_beats_tx`, `xgmi_neighbor_1_beats_tx` | `gpu_xgmi_nbr_0_beats_tx`, `gpu_xgmi_nbr_1_beats_tx` |
| `xgmi_neighbor_N_tx_throughput`, N = 0–5 | `gpu_xgmi_nbr_N_tx_thrput` |
| `gpu_violation_vr_thermal_tracking_accumulated` | `gpu_violation_vr_thermal_residency_accumulated` |
| `gpu_violation_proc_hot_residency_accumulated` | `gpu_violation_processor_hot_residency_accumulated` |
| `gpu_violation_soc_thermal_residency_accumulated` | `gpu_violation_socket_thermal_residency_accumulated` |
| `pcie_nac_received_count` | `pcie_nack_received_count` (also a config field: a `config.json` that names the old one must name the new one) |

### Conditional series: AMD device-metrics-exporter

Some series are not renamed but go blank, or read wrong, only in some configurations. The query is right, so a
rename doesn't fit; `metrics-lint` reports them under `conditional` when a dashboard or rule reads them.

| Series or label | When | Effect | Source |
|---|---|---|---|
| `gpu_afid_errors` | high-resolution mode (`CommonConfig.HighResolution`) is on | not exported | v1.5.4 known issues |
| label `KFD_PROCESS_ID` (also matched as `kfd_process_id`) | high-resolution mode is on | not exported: per-process breakdowns go empty | v1.5.4 known issues |
| `gpu_ecc_correct_total`, `gpu_ecc_uncorrect_total` | high-resolution mode is on | exported, with a known issue the notes don't describe further (basic ECC-based health is still reported); always **info** | v1.5.4 known issues |
| `gpu_mma_activity`, `gpu_jpeg_activity`, `gpu_vcn_activity` | the GPU driver is 6.14.14 or later | deprecated. The v1.4.0 notes name `GPU_VCN_BUSY_INSTANTANEOUS` and `GPU_JPEG_BUSY_INSTANTANEOUS` as the replacements without pairing old and new; nothing is named for MMA activity | v1.4.0 "Deprecated Fields Notice" |

AMD's notes name fields by their config spelling (`GPU_AFID_ERRORS`, `KFD_PROCESS_ID`); the exporter writes them in
lower case, as the notes' own `gpu_afid_errors` and gpu-health's AMD profile (`gpu_ecc_correct_total`, `gpu_id`)
show. The lower-case names of the three deprecated fields and of the label follow that rule; they were not checked
against a live exporter. `GPU_ECC_DEFERRED_TOTAL` is under the same ECC known issue; it is not in the map because
gpu-health doesn't read it and its exported name wasn't checked.

A scrape decides how sure a finding is. High-resolution mode is a setting in the exporter's `config.json`, which
`metrics-lint` doesn't read: without a scrape, a panel on `gpu_afid_errors` is only **info**. With a scrape that has
other `gpu_` series and no `gpu_afid_errors`, the panel is blank today, and high-resolution mode (or an exporter older
than the field) is the likely reason: **error**.

Unit-bearing fields from dcgm-exporter 4.9.0, checked only against a scrape (`unit-change`):

| Old | New | Factor |
|---|---|---|
| `DCGM_FI_DEV_GPU_UTIL` (percent) | `DCGM_FI_DEV_GPU_UTIL_RATIO` (0–1) | ÷ 100 |
| `DCGM_FI_DEV_FB_USED` (MiB) | `DCGM_FI_DEV_FB_USED_BYTES` (bytes) | × 1048576 |

`DCGM_FI_DEV_FB_CAPACITY_BYTES` (collected by default since 4.9.0) is new, with no old field to migrate from.

## Limits

- **Only verified renames.** dcgm-exporter 4.9.0 added 23 unit-bearing fields; only the pairs above are in the map,
  because the full list of old/new pairs isn't published in what we could verify. A guessed pair would tell people to
  rewrite queries that work. Without a scrape, `unit-change` says nothing; with one, `absent` still catches any other
  field the exporter no longer exports.
- **Coverage by prefix.** `absent` trusts that a scrape from one exporter instance covers that exporter. A field
  disabled on some nodes' collector lists, or a metric that only appears under load (a histogram with no
  observations and no `# TYPE` line), can be reported as absent. Scrape a busy node, or several.
- **Not a full PromQL parser.** `__name__` regexes other than plain alternatives, metric names built from Grafana
  variables, and non-Prometheus datasources (Loki, Tempo, SQL) aren't checked. Panel thresholds and units set in
  Grafana's `fieldConfig` aren't read: a panel that switched to `_RATIO` with a percent unit still draws, wrongly scaled.
- **GenAI: tokens only.** Only the token-usage change is in the map. Write-ups of v0.1.0 also describe changes to the
  operation duration metric; they are not in the map because we could not verify them against the upstream text, so
  `gen_ai_client_operation_duration` is checked only by `absent` against a scrape. The old histogram also counted
  embeddings; the new inference counters do not, so a rewritten panel can read lower for a fleet that embeds. Whether
  the new input counter includes cached tokens is not checked here: compare it with the old `_sum` on one emitter
  before trusting a cost panel. Dotted names are read in queries (`{"gen_ai.client.token.usage_sum"}`), but a scrape
  in the UTF-8 exposition format and a dotted label (`{"gen_ai.token.type"="input"}`) are not.
- **AMD: the release notes only.** The 17 renames and the conditional series come from device-metrics-exporter's
  release notes, checked on fixtures written from them, not on a live exporter. Whether an exporter keeps the old
  names next to the new ones is not stated; a scrape tells. The exporter's `config.json` (high-resolution mode,
  profiler metrics, the field list) is not read here.
- **Types are what the exporter declares.** `metric-type` trusts `# TYPE`. Exporters type loosely: a cumulative count
  declared a gauge reads right with `increase()`, which is why such names are skipped and other gauges are only info;
  a rate declared a counter (some profiling fields have been) is the reverse case and is not caught. dcgm-exporter's
  note for #658 names no fields, so the NVLink error matches any `DCGM_*NVLINK*` series the scrape declares a gauge.
- **Library panels** are referenced by uid in a dashboard; lint the library panel's own JSON.
- The YAML reader is a subset (no anchors or tags), enough for rule files and PrometheusRule objects.
