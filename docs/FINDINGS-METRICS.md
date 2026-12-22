# Findings as metrics: OpenTelemetry and Datadog

`fleetops data export otel-metrics` and `fleetops data export datadog` turn the store's current findings into gauges
that the monitoring a team already runs can chart and alert on. The findings are what `fleetops data import findings`
reads from each diagnostic command's `--json` output (`fleetops qos`, `impact`, `dra`, `disagg`,
`nvsentinel-coverage`, `aiinfra inference …`; see [fleetops/docs/QUERY.md](../fleetops/docs/QUERY.md#findings-one-shape-across-the-tools)).
The export doesn't depend on which vendor's accelerators sit behind a finding: it counts what the diagnostic
commands found, so a mixed NVIDIA, AMD and Intel fleet shows up on one dashboard.

Nothing is sent. Each command writes one file, and you post it with the tools you already trust.

```bash
fleetops data import findings qos.json                 # a diagnostic command's --json output
fleetops data export otel-metrics --out findings.otlp.json --tags deployment.environment.name:prod
fleetops data export datadog --out findings.dd.jsonl --tags env:prod,cluster:east
```

## What is exported

| Metric | Unit | Attributes (OTel) / tags (Datadog) | Value |
| --- | --- | --- | --- |
| `aiinfra.finding.count` | `{finding}` | command, severity (critical, high, warning, note), entity type; entity id with `--per-entity` | findings in the command's latest run |
| `aiinfra.finding.run.age` | `s` | command | seconds since that run |

- **Keys:** OTel attributes `aiinfra.finding.command`, `aiinfra.finding.severity`, `aiinfra.finding.entity.type`,
  `aiinfra.finding.entity.id`; Datadog tags `command`, `severity`, `entity_type`, `entity_id`
  ([why](design/2026-12-21-findings-metrics-names-adr.md)).
- **Current means each command's latest run.** One import is one run: its records share one time. The latest run of
  each command between `--at - --max-age` and `--at` counts (defaults: now, and 24 h).
- **Cleared series report 0.** A severity and entity type (or entity, with `--per-entity`) seen in an earlier run in
  the window but not in the latest reports 0, so a dashboard drops to zero instead of showing a gap.
- **Only counts leave.** Titles, actions and evidence stay in the store. With `--per-entity`, entity ids (node, pool,
  claim, GPU names) go into the attributes or tags too; it is off by default, because each entity is one more series,
  and Datadog bills custom metrics by distinct tag combination.
- **Every series has `source:fleetops` (Datadog) or `service.name=fleetops` (OTel resource)**, plus your `--tags`
  (`key:value`, comma-separated; resource attributes in OTLP, tags in Datadog).

## Posting the files

**OpenTelemetry.** `findings.otlp.json` holds one `ExportMetricsServiceRequest` in the OTLP JSON encoding, on one
line: 64-bit integers as decimal strings, keys in lowerCamelCase
([OTLP specification](https://opentelemetry.io/docs/specs/otlp/)). Post it to an OTLP/HTTP receiver's `/v1/metrics`
with `Content-Type: application/json`:

```bash
curl -sf -X POST "$OTLP_ENDPOINT/v1/metrics" -H 'Content-Type: application/json' --data-binary @findings.otlp.json
```

From the collector it goes on to Prometheus, Grafana Mimir, Datadog, New Relic or any other exporter you run.

**Datadog.** `findings.dd.jsonl` holds one `POST /api/v2/series` body per line, each under the API's 512,000-byte
limit, with every series a gauge (`type: 3`) ([Submit metrics](https://docs.datadoghq.com/api/latest/metrics/submit-metrics/)).
Tags follow Datadog's rules (lower case, other characters to `_`, starting with a letter, at most 200 characters,
[Tagging](https://docs.datadoghq.com/getting_started/tagging/)), so what the file says is what Datadog stores. A
`--tags` key that would not start with a letter (`9gpu:x`) is refused before anything is written, and a long tag is
never cut in the middle of a character outside the Basic Multilingual Plane (such as 𠮷).

```bash
while IFS= read -r body; do
  printf '%s' "$body" | curl -sf -X POST "https://api.datadoghq.com/api/v2/series" \
    -H 'Content-Type: application/json' -H "DD-API-KEY: $DD_API_KEY" --data-binary @-
done < findings.dd.jsonl
```

Datadog takes points at most one hour old and ten minutes ahead; the export warns when `--at` is outside that.
Use your site's host (for example `api.datadoghq.eu`) outside US1.

A schedule (cron, a Kubernetes CronJob) that runs the diagnostics, imports them, exports and posts every few minutes
keeps the gauges current.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `--out FILE` | (required) | where to write |
| `--at T` | now | the moment the gauges describe, and their timestamp |
| `--max-age DUR` | `24h` | how old a command's latest run may be and still count (`90m`, `7d`) |
| `--from T` | `--at - --max-age` | the window's start, instead of `--max-age` |
| `--per-entity` | off | one series per entity id |
| `--tags k:v,…` | none | extra resource attributes (OTel) or tags (Datadog) |
| `--json` | off | the result as JSON (`exported`: file, series, payloads, findings, commands, warnings) |

## What is and isn't validated

- **Tested on synthetic records and on real command output:** `fleetops/tests/findings-metrics.test.mjs` imports
  `fleetops qos`'s real `--json` output on the example fleet, exports both formats, and reads the OTLP file back with
  fleetops' own OTLP metrics reader (the one `fleetops serve` ingests with). Datadog payload splitting is tested
  with 6,000 entities.
- **Not tested:** posting to a running OpenTelemetry collector or to Datadog's API; both formats are written from
  their published specifications, cited above.
- **Limits:** a clean run imports no records, so a finding that a newer clean run no longer reports stays current
  until a run with findings replaces it or it ages past `--max-age`. `aiinfra.finding.run.age` shows how old each
  command's last run with findings is; set `--max-age` near the diagnostics' schedule.
