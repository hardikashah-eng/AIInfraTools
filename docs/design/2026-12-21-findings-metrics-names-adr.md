# ADR: names of the findings metrics

Date: 2026-12-21. Status: proposed (draft PR).

## Context

`fleetops data export otel-metrics|datadog` writes findings as metrics. Once a team builds dashboards and monitors on
them, renaming a metric, a unit or an attribute breaks those silently, the same kind of break `gpu-health
metrics-lint` exists to catch for exporter renames.

## Decision

- Metrics: `aiinfra.finding.count` (unit `{finding}`) and `aiinfra.finding.run.age` (unit `s`), both gauges.
  `.count` because the value goes up and down (OpenTelemetry naming: non-monotonic counts use `.count`, not a plural
  or `_total`); `aiinfra.` as the namespace, shared by every tool in the repository.
- OTel attributes: `aiinfra.finding.command`, `aiinfra.finding.severity`, `aiinfra.finding.entity.type`,
  `aiinfra.finding.entity.id`; resource `service.name=fleetops`.
- Datadog tags: `command`, `severity`, `entity_type`, `entity_id`, `source:fleetops`. Short keys because Datadog tags
  are a flat namespace shared with the team's own, and `source` and `command` read naturally in its query editor.
- Severity values are fleetops' four: `critical`, `high`, `warning`, `note`.

## Consequences

- A later rename keeps the old name alongside the new one for at least one minor release, and the CHANGELOG says so.
- Adding an attribute or tag is safe; removing or renaming one is a breaking change under the same rule as `--json`
  output (see schemas/README.md).
- The two targets use different key spellings for the same fields (dots in OTel, underscores in Datadog). A
  collector translating OTLP to Datadog keeps the OTel spellings; docs/FINDINGS-METRICS.md says which file gives
  which.
