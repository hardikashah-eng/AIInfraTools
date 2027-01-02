# Vertex AI Provisioned Throughput (`aiinfra hybrid vertex-pt`)

A hybrid fleet that buys Provisioned Throughput (GSUs) for the Gemini or partner models it serves on Google Cloud
needs three answers that the console gives one model at a time: **how full do the GSUs run, how much traffic spilled
to pay-as-you-go, and how many GSUs does the traffic actually need?** `vertex-pt` answers them for every model at
once, from the Cloud Monitoring metrics Google already publishes. It is the Google Cloud counterpart of
[`bedrock-quota`](BEDROCK-QUOTA.md).

```bash
aiinfra hybrid vertex-pt --metrics pt-metrics.json            # a table and findings
aiinfra hybrid vertex-pt --metrics pt-metrics.json --json     # the same, as JSON
aiinfra hybrid vertex-pt --metrics pt-metrics.json --fail     # exit 3 when spillover reaches --spill-error
```

## What it reads

Google's [Use Provisioned Throughput](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/provisioned-throughput/use-provisioned-throughput)
page (last updated 2026-12-23) lists these Cloud Monitoring metrics under
`aiplatform.googleapis.com/publisher/online_serving/`:

| Metric | Google's description | Used for |
|---|---|---|
| `dedicated_gsu_limit` | "Dedicated limit in GSUs" | GSUs bought |
| `dedicated_token_limit` | "Dedicated limit in tokens per second" | the limit utilization is measured against |
| `consumed_token_throughput` | "Throughput usage, which accounts for the burndown rate in tokens and incorporates quota reconciliation" | what the order carried |
| `token_count` | "Accumulated input and output token count" | tokens by traffic type |
| `model_invocation_count` | "Number of model invocations (prediction requests)" | requests by traffic type |
| `first_token_latencies` | "Duration from request received to first token returned" | time to first token by traffic type |
| `dedicated_character_limit`, `consumed_throughput`, `character_count` | the same in characters | character-based models |

Traffic is split by type. Google's dashboards "show dedicated and spillover traffic as two separate lines"; the
series carry `request_type` (`dedicated`, `spillover`, `shared`). A series without `request_type` is read by whichever
label carries one of those values.

Give it either:

- **Cloud Monitoring `projects.timeSeries.list` responses** (JSON; one page, a list of pages, or a bare list of
  series), for example one request per metric with the filter
  `metric.type = "aiplatform.googleapis.com/publisher/online_serving/consumed_token_throughput"` and an aligner that
  gives one point per minute. Gauges (limits, throughput) are read as they are; counts (`model_invocation_count`,
  `token_count`) are summed; latency distributions are averaged by their counts.
- **Rows** from any tool (CSV or JSON lines): `time`, `metric` (the short name or the full type), `model`,
  `request_type`, `value`, and `count` for latency means.

The model is the series' resource labels whose names contain "model" (and the `location`, since an order is for a
model in a region), or the label you name with `--model-label`. The example file's resource labels are illustrative.

## What it reports

Per model: GSUs, tokens per second per GSU (the token limit over the GSU limit, from your own data), utilization
(consumed over the limit per interval: peak, p95, mean, intervals at or over the limit, intervals at or over `--near`),
the GSUs the measured peak and p95 need, invocations and tokens by traffic type, the spillover and shared shares, and
time to first token by traffic type.

| Finding | Severity | When |
|---|---|---|
| `spillover` | warning; error at or above `--spill-error` (default 10%) | Some tokens (or requests) ran as spillover. When p95 utilization is under the limit, the overflow comes from bursts shorter than the metric's interval: Google says that "over a period of one second, if a burst of traffic exceeds your Provisioned Throughput quota … the entire request is processed as spillover traffic". The message compares time to first token for spilled and dedicated requests when both are exported. |
| `saturated` | warning | p95 utilization at or above `--near` (default 90%). |
| `pt-unused` | warning | GSUs bought, but every request was shared or spillover: nothing ran on the order. |
| `idle-gsus` | info | No spillover, and the measured peak needs fewer GSUs than were bought. |
| `shared-traffic` | info | Requests ran as shared while the order was active (pay-as-you-go by request header). |
| `no-dedicated-limit` | info | Traffic for a model with no dedicated limit series: no order in the data, or the limit wasn't exported. |

The verdict is `spilling`, `saturated`, `unused`, `headroom` or `ok`, in that order.

```
$ aiinfra hybrid vertex-pt --metrics examples/vertex-pt-timeseries.json
Vertex AI Provisioned Throughput: spilling (0 error, 2 warning, 3 info) across 3 models

model                               GSUs  per GSU/s  peak   p95    need pk/p95  spill   shared
gemini-2.5-flash @ us-central1      25    2690       98%    97.6%  25/25        2.7%    0%
gemini-2.5-flash-lite @ us-central1 –     –          –      –      –            0%      100%
gemini-2.5-pro @ us-central1        10    650        35%    34.9%  4/4          0%      13%

warning spillover  gemini-2.5-flash @ us-central1: 2.7% of tokens spilled to pay-as-you-go (2.9% of invocations); the measured peak needs 25 GSUs against 25 bought; spilled requests waited 690 ms for the first token against 410 ms on the order
…
```

The example's numbers are illustrative, not measurements.

## Units to buy at a headroom share

`gsusNeeded` is the GSUs the measured peak and p95 need with every GSU at its full limit. Buying to that exact count
leaves no room for a burst, and a burst over the quota spills whole requests. `gsusRecommended` gives the count at
`--headroom` (default 80%): the GSUs at which the measured peak runs at that share of the limit.

```bash
node tools/hybrid.mjs vertex-pt --metrics examples/vertex-pt-timeseries.json --headroom 80
```

A model whose bought GSUs carry the peak but not at the headroom share gets an info finding, `headroom-thin`, with the
recommended count and how much of a rise would spill. It is not raised for a model that already spills or runs
saturated, since those findings say the same thing more strongly.

The analysis has no prices, so it does not say what a GSU costs or what the pay-as-you-go overflow costs. Put the
recommended count next to the order's price to decide. The measured peak is also the peak of the exported intervals,
so a peak shorter than the metric's interval can be missed.

## Limits

- Utilization is per exported interval. Provisioned Throughput checks each request against a rolling enforcement
  period, so a minute under the limit can still hold a spilling burst: read `spillover` together with the p95.
- Usage is reported "after quota reconciliation takes place", as Google's dashboards report it.
- For Anthropic models Google says the Provisioned Throughput filter covers only `tokens` and `token_count`, so their
  utilization may not be computable from these metrics.
- GSUs needed is the measured throughput over tokens per GSU, rounded up: it is what this window needed, not a
  forecast, and it carries no headroom. Google's minimum order sizes and terms are not applied.
- Read-only and offline: it reads files and makes no Google Cloud call.
