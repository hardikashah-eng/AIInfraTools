# Findings as OpenTelemetry and Datadog metrics

Date: 2026-12-21. Status: draft PR. Backlog item: AIT-26 (Exports to Grafana dashboards, Datadog custom metrics and
OTel metrics), the part that stands on `main` today.

## Problem

fleetops already puts every diagnostic command's findings in one shape (`finding` records, `fleetops data import
findings`), and Grafana reads incidents and series from `fleetops serve` through the Infinity data source. But a
platform team that watches Datadog, or runs an OpenTelemetry collector in front of Prometheus, Mimir or a vendor
backend, has no way to see those findings where it already alerts. AIT-26's validation line is "a partner sees
findings inside the tool they already use"; today that means opening Studio or Infrascry, a second pane of glass.

## Item and goal

- **Item:** AIT-26, P1, April milestone "Hybrid Inference Review". It depends on AIT-25 (the Hybrid Inference Review,
  open PR #226) for its review findings. The part built here does not: it exports the `finding` records already on
  `main`. When #226 merges, its findings can be written as `finding` records and flow through the same export.
- **Goal served:** an intelligence platform for heterogeneous fleets that fits into an enterprise's existing
  monitoring rather than replacing it. Findings from NVIDIA, AMD, Intel and other fleets land on one dashboard because
  the export counts findings, not vendor metrics.

## Goals

- Two targets on the existing `fleetops data export`: `otel-metrics` (OTLP/JSON `ExportMetricsServiceRequest`) and
  `datadog` (`POST /api/v2/series` bodies).
- Gauges an alert can be written on: findings by command, severity and entity type, and how old each command's
  latest run is.
- Cleared findings drop to 0 rather than leaving a gap.
- Low cardinality by default; per-entity series when asked.
- No network, no new dependency, no new store record kind, no `--json` schema change for existing commands.

## Non-goals

- Sending anything. The files are posted with `curl` or a collector the team already trusts; fleetops keeps its
  on-prem, no-egress default.
- A Grafana dashboard for findings. Grafana already reads `fleetops serve`; a findings panel there is a follow-up.
- Datadog Events or OTel logs for each finding's text. Titles and evidence can hold node and pod names; counts are
  the safe first step.
- Hybrid Inference Review findings (AIT-25): they arrive with #226.

## Design

```mermaid
flowchart LR
  C[diagnostic commands --json: qos, impact, dra, disagg, aiinfra inference …] --> I[fleetops data import findings]
  I --> S[(store: finding records)]
  S --> F[currentFindings: latest run per command in the window, zero-fill]
  F --> O[toOtlp: aiinfra.finding.count, aiinfra.finding.run.age]
  F --> D[toDatadog: type 3 gauges, normalized tags, split at 512000 bytes]
  O --> FO[findings.otlp.json] --> COL[OTel collector /v1/metrics]
  D --> FD[findings.dd.jsonl] --> DD[Datadog /api/v2/series]
```

- `fleetops/src/findings-metrics.mjs` holds the logic (pure functions plus one writer). `fleetops/tools/cmd/data.mjs`
  adds the two targets to `data export`; `help.mjs` documents them. The command is already classed as read-only
  `run_command` in `mcp/catalog.mjs`, so agents reach it with no catalog change.
- **Current:** one import is one run (its records share `t`). For each command, the newest `t` in
  `[at - maxAge, at]` is the current run.
- **Rows:** keyed by command, severity, entity type (plus entity id with `--per-entity`). Every key seen in the
  window appears; its value is the count in the current run, so a cleared one is 0.
- **OTLP:** OTLP JSON encoding (decimal-string int64, lowerCamelCase keys, integer enums), gauge data points with
  `asInt`, resource `service.name=fleetops` plus `--tags`. Names follow OTel naming guidance: `.count` for a
  non-monotonic count, unit `{finding}`.
- **Datadog:** `type: 3` (gauge), `points: [{ timestamp, value }]`, tags normalized the way Datadog stores them,
  payloads split under 512,000 bytes and written one per line. A warning when `--at` is outside Datadog's accepted
  window (1 hour old, 10 minutes ahead).

Sources: [OTLP specification](https://opentelemetry.io/docs/specs/otlp/),
[OTel naming](https://opentelemetry.io/docs/specs/semconv/general/naming/),
[OTel metrics units](https://opentelemetry.io/docs/specs/semconv/general/metrics/),
[Datadog Submit metrics](https://docs.datadoghq.com/api/latest/metrics/submit-metrics/),
[Datadog tagging](https://docs.datadoghq.com/getting_started/tagging/).

## Alternatives

- **Send from fleetops (an OTLP exporter or Datadog client in `fleetops serve`).** One step fewer for the user, but it
  adds outbound calls and API keys to a service whose default is no egress, and needs retries and backoff. Rejected
  for now; files keep the decision with the operator.
- **A Prometheus `/metrics` endpoint on `fleetops serve`.** Natural for Prometheus users, but it only helps those who
  scrape fleetops, and Datadog users would still need a translation. A good follow-up that can reuse
  `currentFindings`.
- **Emit every finding as an event (Datadog Events, OTel logs).** Richer, but carries titles and evidence out of the
  store, and event volume is harder to budget. Deferred.
- **Count all findings in the window, not the latest run.** Simpler, but a finding reported by 24 hourly runs would
  count 24 times; the latest run matches "what needs a person now".

## Testing

`fleetops/tests/findings-metrics.test.mjs` (7 tests):

- latest run per command, zero-fill, window and `--at` in the past; per-entity series;
- OTLP shape (string int64, keys, units) and a read-back through `otlpMetricsToSeries`, the reader `fleetops serve`
  ingests OTLP metrics with;
- Datadog type, points, normalized tags, and splitting 6,000 entities into payloads under 512,000 bytes;
- tag rules and `--tags` parsing; the Datadog time-window warning; an empty store;
- the CLI on real `fleetops qos --json` output on the example fleet: import, both exports, read back.

## Risks

- **A clean run leaves stale findings.** Imports with no findings write no records, so the export cannot tell "ran
  and found nothing" from "did not run". Mitigated by the 24 h window and `aiinfra.finding.run.age`; fixed properly
  by the follow-up below.
- **Cardinality and cost in Datadog** with `--per-entity` on large fleets: off by default and documented.
- **Untested against live endpoints:** both formats are written from the published specifications and the OTLP side
  is read back by fleetops' own reader, but nothing was posted to a real collector or to Datadog.
- **Datadog unit metadata** is not set: Datadog's unit names were not checked against its unit list, so the series go
  without a unit rather than with a wrong one.

## Trade-offs and assumptions

- Defaulted, reversible: a 24 h window (`--max-age`), aggregated series (no entity ids), `source:fleetops` and
  `service.name=fleetops` on every series, timestamps at `--at` (default now) rather than the run time, so Datadog
  accepts them.
- Hard to reverse: the metric names, units and attribute keys, once dashboards and monitors use them. Recorded in
  [the ADR](2026-12-21-findings-metrics-names-adr.md).
- Assumed: one import is one run of one command. A file holding two commands' output would need two imports, as today.
- Docs: the full page is `docs/FINDINGS-METRICS.md` at the repository root (not in the npm package, to keep the
  package small); `fleetops/docs/QUERY.md` gets two lines pointing to it.

## Follow-ups

- Record clean runs at import (a run marker, or a `finding` with severity `none`) so cleared findings go to 0 at once.
- A findings panel on the Grafana dashboard that `aiinfra up` installs, through `/api/fleet-query`.
- A Prometheus `/metrics` endpoint on `fleetops serve` from `currentFindings`.
- Write AIT-25's Hybrid Inference Review findings as `finding` records once #226 merges.
- Post to a collector in CI (an OTel collector container with the debug exporter) to check the file end to end.
