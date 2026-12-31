# Foundry provisioned throughput: utilization, 429s and spillover

A hybrid fleet often buys provisioned throughput (PTUs) for Azure OpenAI in Microsoft Foundry: a steady share of its
traffic, a model it does not host, or a region it has no GPUs in. Three things about those deployments are hard to see
in the portal at once:

- **Utilization reaches 100% and requests are refused.** "PTU deployment utilization = (PTUs consumed in the time
  period) / (PTUs deployed in the time period)", and "when utilization reaches 100%, the service returns HTTP 429
  immediately", with `retry-after` and `retry-after-ms` headers
  ([provisioned deployments in production](https://learn.microsoft.com/azure/foundry/openai/how-to/provisioned-get-started)).
  The metric is `AzureOpenAIProvisionedManagedUtilizationV2`. The older `AzureOpenAIProvisionedManagedUtilization` is
  deprecated and "no longer recommended"
  ([monitoring reference](https://learn.microsoft.com/azure/foundry/openai/monitor-openai-reference)).
- **Spillover hides the overflow.** A provisioned deployment with `spilloverDeploymentName` (or a request with the
  `x-ms-spillover-deployment` header) sends its non-200 answers to a standard deployment of the same model and version:
  429 when the PTUs are used up, 400 on long context, 500 and 503. The spilled requests show up only on the standard
  deployment, as `AzureOpenAIRequests` with `IsSpillover = True`, and are billed at its token rates. The provisioned
  deployment's own request count holds only what it served
  ([spillover traffic management](https://learn.microsoft.com/en-us/azure/ai-services/openai/how-to/spillover-traffic-management)).
  An alert on the PTU deployment's 429s stays quiet while the overflow is paid at pay-as-you-go rates.
- **Idle PTUs cost the same as busy ones.** The hourly charge is for every PTU deployed.

This command reads the metrics you already have in Azure Monitor, and optionally the deployment list, offline, and
shows all three per deployment. It complements [Bedrock quota headroom](BEDROCK-QUOTA.md) for the AWS side.

```bash
RES=$(az cognitiveservices account show -n my-foundry -g my-rg --query id -o tsv)
az monitor metrics list --resource "$RES" --metrics AzureOpenAIProvisionedManagedUtilizationV2 \
  --aggregation Maximum --interval PT1M --dimension ModelDeploymentName \
  --start-time 2026-12-30T00:00:00Z --end-time 2026-12-31T00:00:00Z -o json > util.json
az monitor metrics list --resource "$RES" --metrics AzureOpenAIRequests \
  --aggregation Total --interval PT1M --dimension ModelDeploymentName StatusCode IsSpillover \
  --start-time 2026-12-30T00:00:00Z --end-time 2026-12-31T00:00:00Z -o json > requests.json
az cognitiveservices account deployment list -n my-foundry -g my-rg -o json > deployments.json
aiinfra hybrid foundry-ptu --metrics util.json --metrics requests.json --deployments deployments.json
```

The example ([examples/foundry-ptu.sh](../examples/foundry-ptu.sh)) has two hours of four deployments in one resource.
The values are synthetic; the shape is what the Azure Monitor Metrics API returns.

- `gpt-4.1-ptum` (global, 100 PTUs) is at 100% for 8 minutes. It records no 429s: the overflow went to
  `gpt-4.1-paygo`, which received 324 spilled requests, 8 of which it refused too.
- `o4-mini-ptu` (data zone, 50 PTUs) has no spillover and answered 132 requests with 429.
- `gpt-4o-ptu` (200 PTUs) never goes above 13%.

## Inputs

- `--metrics FILE`, repeatable. Accepts:
  - Azure Monitor Metrics responses (`az monitor metrics list -o json`, or the REST API): one response or a list of
    them. Dimension names are matched without case, since the service can return them lowercased. Utilization reads
    the `maximum` of each interval, or the `average` if that is all there is (a note says so); requests read the
    `total`.
  - rows from any export (CSV, JSON lines or JSON) with `t` (or `timestamp`), `deployment` (or
    `ModelDeploymentName`), `metric`, `value`, and for requests `statusCode` and `isSpillover`.

  Series not split by `ModelDeploymentName` are skipped: one figure for the whole resource says nothing per
  deployment. The output lists what was skipped.
- Metrics read: `AzureOpenAIProvisionedManagedUtilizationV2`, `AzureOpenAIRequests`, and the deprecated
  `AzureOpenAIProvisionedManagedUtilization` only for a deployment with no V2 points. Utilization is not exported by
  diagnostic settings, so it comes from the Metrics API. The Cognitive Services request metrics (`BlockedCalls`,
  `ClientErrors`, `Latency`, `TotalErrors`) are marked "Do not use for Azure OpenAI service": they are skipped with a
  note.
- `--deployments FILE`: `az cognitiveservices account deployment list -o json` (or `{ "value": [...] }`). It gives each
  deployment's SKU (`ProvisionedManaged`, `GlobalProvisionedManaged`, `DataZoneProvisionedManaged`, `Standard`,
  `GlobalStandard`, `DataZoneStandard`…), PTUs (`sku.capacity` on provisioned SKUs), model and version, and
  `properties.spilloverDeploymentName`. Without it, a deployment with utilization points is taken as provisioned and
  spillover settings are unknown.
- `--near PCT` (default 90): a peak at or above this, but under 100%, is `ptu-near`.
- `--idle PCT` (default 25): a provisioned deployment whose p95 utilization is under this over at least an hour is
  `ptu-idle`. This is a heuristic, not a Microsoft threshold.
- `--fail`: exit 3 on an error finding.

## What it reports

Per deployment, highest utilization first:

- SKU, PTUs, model and version, the spillover target (`spilloverTo`) and the provisioned deployments that spill here
  (`spilloverFrom`);
- utilization: the metric and statistic read, the interval, peak and when, p95, mean, and minutes at 100% or more and
  at `--near` or more (intervals times their length);
- requests: total, 2xx, 429, other 4xx, 5xx, those with no status, the 429 share and the minutes with a 429, and the
  spilled requests that arrived here (`spilledIn`), with those that failed here too and their codes.

| id | severity | when |
| --- | --- | --- |
| `throttled-no-spillover` | error | a provisioned deployment answered 429 and has no `spilloverDeploymentName` |
| `spillover-target-missing` | error | `spilloverDeploymentName` names a deployment not in the list |
| `spillover-target-not-standard` | error | the target is not a standard (pay-as-you-go) deployment |
| `spillover-model-mismatch` | error | the target runs another model or version (both known) |
| `ptu-saturated` | warning | utilization at 100% or more for some interval |
| `ptu-near` | warning | peak at `--near` or more, under 100% |
| `throttled` | warning | 429s on a provisioned deployment whose spillover is set or unknown |
| `spillover-hidden` | warning | spilled requests arrived on a standard deployment, naming where from |
| `spillover-failed` | warning | some spilled requests failed on the target too |
| `ptu-idle` | info | p95 under `--idle` over an hour or more |
| `spillover-off` | info | a global or data zone provisioned deployment with no spillover and no 429s (Microsoft recommends it for these) |
| `no-utilization` | note | a provisioned deployment with no utilization points |
| `deprecated-utilization-metric` | note | only the V1 utilization metric was there |
| `average-utilization` | note | utilization was exported as an Average, which smooths bursts away |
| `no-status-split` | note | requests not split by `StatusCode` |
| `legacy-metric` | note | Cognitive Services request metrics in the input |
| `maybe-top-10` | note | a metric came back with exactly 10 series |

The verdict is `misconfigured` (a spillover setting that cannot work), `throttled`, `saturated` (at 100%, or overflow
spilled), `near_capacity` or `ok`.

## Trade-offs and limits

- Spillover by header (`x-ms-spillover-deployment` on some requests only) is not visible in the deployment list, so a
  deployment that relies on it reads as having no spillover. Microsoft's page does not say whether `IsSpillover` tells
  the two ways apart: both are counted alike on the target.
- When several provisioned deployments spill to one standard deployment, the metric does not say which one each
  request came from: the finding names them all.
- `AzureOpenAIRequests` counts requests, not tokens. The token metrics have no `IsSpillover` dimension, so what the
  overflow cost in tokens is not computed here.
- Utilization split by another dimension (`StreamType`) gives several series per deployment. The highest each interval
  is used.
- Azure Monitor returns the top 10 series of a split unless asked for more. With many deployments or status codes, raise
  the Metrics API's `top` parameter; the `maybe-top-10` note flags a response with exactly ten.
- Run it once per Foundry resource: deployment names are unique only within one.
