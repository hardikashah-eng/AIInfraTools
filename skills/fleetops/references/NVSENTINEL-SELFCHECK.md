# NVSentinel self-check

NVSentinel turns a GPU fault into an action through a pipeline:

1. **Detect.** Health monitors on each node publish health events to the node-local platform connector. The monitors
   are the GPU health monitor (through DCGM) and the NIC, syslog and CSP monitors. The metadata collector ties GPUs to
   pods.
2. **Ingest.** The platform connector stores the events and writes node conditions and events.
3. **Follow.** fault-quarantine, node-drainer and fault-remediation follow the datastore's change streams.
4. **Act.** They cordon, drain and create remediation resources. The janitor reboots, terminates or resets GPUs.

Each stage can lose an event without the fault going away:

- a monitor whose platform connector socket is missing;
- a Kubernetes write dropped at its deadline;
- a change stream that fell behind or used up its reopen budget;
- a recommended action no remediation supports.

[`nvsentinel-coverage`](NVSENTINEL-COVERAGE.md) still says the node is watched, because it is. The fault just never
reaches a cordon.

Every component exposes Prometheus metrics about its own work. NVSentinel's
[metrics reference](https://docs.nvidia.com/nvsentinel/observability/metrics-reference) lists them. This command reads
scrapes of those metrics and says, stage by stage, where events are lost, late or refused.

```bash
# one file per component pod (kubectl port-forward, or curl from inside the cluster; :2112/metrics is typical)
fleetops nvsentinel-selfcheck scrapes/now/*.prom --before "$(ls scrapes/1h-ago/*.prom | paste -sd, -)"
# or a Prometheus federate dump of the same series
fleetops nvsentinel-selfcheck federate.txt --json
```

The example ([examples/nvsentinel-selfcheck](../examples/nvsentinel-selfcheck/README.md)) has synthetic scrapes of seven
components, taken an hour apart. It reports two critical findings: writes for unhealthy events dropped at a deadline,
and fault-quarantine's change stream out of its reopen budget. It reports five high findings: sends skipped with no
platform connector, DCGM probe hangs, a stalled NIC poll, node-drainer 25 minutes behind, and an unsupported
remediation action. It also reports three warnings. Every stage is `losing`.

## Inputs

- `SCRAPE...`: Prometheus text exposition, as `/metrics` returns it, or a federate dump. Several files are read
  together. A sample with a `pod` or `instance` label is that pod's. Without one, the file name stands for the pod, so
  name scrapes by pod.
- `--before SCRAPE[,SCRAPE...]`: the same sources scraped earlier, with the same file names (or the same `pod` and
  `instance` labels). Counters become increases between the two scrapes, and a counter that went down (a restart)
  counts from zero. Without `--before`, counters are totals since each process started, so an old, fixed problem still
  shows. The output says which.
- `--at T`: the time of the scrape, for the timestamp gauges (default: now).
- `--lag` (default 900 s): a change stream lag above this is `change-stream-behind`. 900 s is the threshold of the
  reference's `ChangeStreamConsumerBehind` alert, which also waits 10 minutes; a single scrape cannot.
- `--stall` (default 10 min): how old a NIC poll cycle may be, and how long after its start the metadata collector may
  still be at 0, before either counts as stalled.
- `--fail`: exit 3 on a critical or high finding.

## What it checks

| stage | id | severity | from |
| --- | --- | --- | --- |
| detect | `publisher-no-connector` | high | `nvsentinel_health_events_publisher_skipped_pc_unavailable_total` per monitor |
| detect | `publisher-dropped` | high | `nvsentinel_health_events_publisher_dropped_total` (every `reason` but `withdrawn`) |
| detect | `publisher-send-errors` | warning | `nvsentinel_health_events_publisher_sends_error_total` by gRPC `code` |
| detect | `gpu-monitor-events-lost` | high | `health_events_insertion_skipped_pc_unavailable_total`, `health_events_insertion_to_uds_error_total`, `health_events_direct_publish_dropped_total` |
| detect | `dcgm-probe-hangs` | high | `dcgm_probe_hangs_total` (the watchdog deadline was exceeded) |
| detect | `dcgm-api-failures`, `monitor-callback-failures` | warning | `dcgm_api_failures_total`, `callback_failures_total` |
| detect | `metadata-collection-stalled` | high (note without a start time) | `metadata_collector_collection_completed_timestamp_seconds` still 0 longer than `--stall` after `process_start_time_seconds` |
| detect | `pod-mapper-failing` | warning | `metadata_collector_pod_mapper_consecutive_failures` above 0 |
| detect | `nic-monitor-stalled` | high | `time() - nic_health_monitor_poll_cycle_last_completed_timestamp_seconds` above `--stall`, per node and category |
| detect | `nic-port-blips` | warning | `nic_health_monitor_port_state_blips_total`: flaps inside the hold-down never become events |
| detect | `nic-state-check-errors`, `csp-api-errors` | warning | `nic_health_monitor_state_check_errors_total`, `csp_health_monitor_csp_api_errors_total` |
| ingest | `dropped-unhealthy-writes` | critical | `k8s_platform_connector_dropped_writes_total{is_healthy="false"}` |
| ingest | `dropped-writes`, `node-condition-failures` | warning | the other dropped writes; `k8s_platform_connector_node_condition_update_total{status="failed"}` |
| ingest | `sender-refused` | high | `platform_connector_auth_violations_total`, every reason but the three "no verdict" ones |
| ingest | `auth-no-verdict`, `deployment-refusals` | warning | `reason` `validator_unavailable`, `validator_timeout`, `validator_error`; `platform_connector_deployment_refusals_total` |
| follow | `change-stream-exhausted` | critical | `change_stream_reopens_total{result="exhausted"}`: the consumer is expected to exit |
| follow | `change-stream-behind` | high | `change_stream_lag_seconds` above `--lag` |
| follow | `datastore-not-connected` | high | `datastore_connected` 0 |
| follow | `change-stream-reopen-failures`, `change-stream-lag-unknown`, `resume-token-recovered` | warning | `result="failure"`, `change_stream_lag_known` 0, `change_stream_resume_token_recoveries_total` |
| act | `breaker-open` | critical | `fault_quarantine_breaker_state` 1 with a `state` matching open or tripped |
| act | `remediation-unsupported`, `janitor-failed` | high | `fault_remediation_unsupported_actions_total`; `janitor_actions_count{status="failed"}` |
| act | `quarantine-backlog`, `quarantine-errors`, `drain-waiting`, `drain-errors`, `remediation-errors`, `gpu-reset-failures`, `exporter-failures` | warning | the backlog gauge, processing errors, `node_drainer_waiting_for_timeout` 1, `gpu_reset_failure_reasons_total`, `health_events_exporter_events_published_total{status="failure"}` |

Each stage is `losing` (a critical or high finding), `degraded` (a warning), `ok`, or `not_scraped` when no metric of
that stage was in the scrapes. A stage you did not scrape is never reported as ok. The verdict is `losing_events`,
`degraded`, `warnings` or `healthy`. The output also carries the breaker's utilization and the
`nvsentinel_feature_flag_enabled` flags.

`--json` gives `{ "nvsentinelSelfcheck": { kind: "fleetops.nvsentinel-selfcheck", at, window, verdict, counts, stages,
sources, breakerUtilization, featureFlags, thresholds, findings, scope } }`. Each finding has `severity`, `stage`, `id`,
`component`, `message`, `action`, `evidence` (the series) and `source`.

## Trade-offs, assumptions, caveats

- **Metric names are from the reference as published for v1.32.0.** NVSentinel releases weekly. A renamed metric shows
  up as a `not_scraped` stage or a missing finding, never as a false alarm. Check one scrape against your release before
  you alert on the result.
- **Some label values are not documented.** These include the breaker's `state` values and the reasons for dropped
  writes. The breaker counts as open when a `state` label matching open or tripped is 1. Reasons are reported as they
  come.
- **One scrape is an instant.** The reference's alerts wait 10 minutes. A lag spike that clears in seconds can be
  reported here, so scrape twice before acting on `change-stream-behind`.
- **`--before` matches by file name or pod.** Scrapes of a pod that restarted under a new name do not match, so its
  counters count from zero.
- **Not a GPU health check.** Active GPU faults, XIDs and DCGM health are other tools' work: `gpu-health`,
  `nvsentinel-coverage` and `fleetops logs`. This only asks whether NVSentinel carries them through.
