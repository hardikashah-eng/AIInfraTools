# Bedrock quota headroom

A hybrid fleet often sends some of its traffic to Amazon Bedrock: overflow from its own GPUs, a model it does not host,
or a region it has no capacity in. There it runs into the account's tokens-per-minute (TPM) quota per model. Bedrock
does not count tokens the way the bill does
([how tokens are counted](https://docs.aws.amazon.com/bedrock/latest/userguide/quotas-token-burndown.html)):

- **At the start of a request**, it deducts the total input tokens plus `max_tokens`. A request that would go over the
  quota is throttled.
- **At the end**, it settles on `InputTokenCount + CacheWriteInputTokenCount + OutputTokenCount × burndown rate`, and
  gives the rest back. Cache reads do not count. Each Anthropic model card lists its output burndown rate. GPT-5.6 Sol,
  Terra and Luna on `bedrock-runtime` burn 10x, and other models 1:1.

CloudWatch's `EstimatedTPMQuotaUsage` (namespace `AWS/Bedrock`, per `ModelId`, one-minute) is the settled figure. AWS
calls it "an approximation" that "does not reflect the reservation-based token consumption that drives throttling
decisions" ([runtime metrics](https://docs.aws.amazon.com/bedrock/latest/userguide/monitoring-runtime-metrics.html)).
That leaves two things invisible in the console:

- **A quota sized on token counts runs out sooner than expected.** With a 5x burndown, output that is 7% of the tokens
  can be a quarter of the quota.
- **A model can be throttled with estimated use well under the quota.** Callers with a large `max_tokens` reserve far
  more than they use.

There is also a daily quota, and since 21 September 2026 it is shared. Bedrock "replaced the per-model *Model
invocation max tokens per day* quota with a *Cross-Model Max Tokens Per Day* quota that is scoped per account, per
Region across all supported Amazon Bedrock models"
([document history](https://docs.aws.amazon.com/bedrock/latest/userguide/doc-history.html)), counted like the
per-minute quota. One model's burst now spends every other model's day, and no CloudWatch metric or console page adds
the models up.

This command reads the metrics you already have in CloudWatch, offline, and shows all three.

```bash
aiinfra hybrid bedrock-quota --emit-queries q.json --models us.anthropic.claude-sonnet-4-6-v1,us.anthropic.claude-sonnet-4-5-v1
aws cloudwatch get-metric-data --metric-data-queries file://q.json \
  --start-time 2026-12-23T00:00:00Z --end-time 2026-12-24T00:00:00Z --output json > bedrock.json
aiinfra hybrid bedrock-quota --metrics bedrock.json --quota us.anthropic.claude-sonnet-4-6-v1=1000000 --max-tokens 32000
```

The example ([examples/bedrock-quota.sh](../examples/bedrock-quota.sh)) has ten minutes of two Claude Sonnet
cross-Region inference profiles. The values are synthetic; the shape is what `get-metric-data` returns for
[bedrock-quota-queries.json](../examples/bedrock-quota-queries.json).

- Sonnet 4.6 peaks at 85% of a 1,000,000 TPM quota.
- Its output burns 5x: 6.6% of the tokens, but 26% of the quota used.
- 9 requests were throttled in a minute when estimated use was 71% of the quota.
- With `max_tokens` 32000, the busiest minute could reserve about 3,000,000 tokens. A `max_tokens` of at most 5013
  would fit, against an average output of 600 tokens.

## Inputs

- `--metrics FILE`, repeatable. Accepts:
  - `aws cloudwatch get-metric-data` output: one page, a list of pages, or results with the same `Id` across pages,
    which are merged;
  - rows from any export (CSV, JSON lines or JSON) with `t` (or `timestamp`), `model` (or `ModelId`), `metric`,
    `value` and an optional `period`.

  A result is matched to its metric and `ModelId` through `--queries` (the `--metric-data-queries` you ran), or through
  a label of the form `<metric> <ModelId>`, which is how `--emit-queries` labels them. Series with a `ContextWindow`
  dimension are skipped, since they are a subset of the `ModelId` series. So are other namespaces and series with no
  `ModelId`. The output lists what was skipped.
- Metrics read: `Invocations`, `InvocationThrottles`, `InvocationClientErrors`, `InvocationServerErrors`,
  `InputTokenCount`, `OutputTokenCount`, `CacheReadInputTokenCount`, `CacheWriteInputTokenCount` and
  `EstimatedTPMQuotaUsage` (Sum), and `TimeToFirstToken` (Average). A period longer than a minute is spread evenly
  over its minutes, which flattens the peaks, and the scope says so.
- `--quota [MODEL=]TPM`, repeatable: the tokens-per-minute quota from Service Quotas for that model (on-demand or
  cross-Region, whichever the traffic uses). A bare number applies to every model.
- `--max-tokens [MODEL=]N`, repeatable: the `max_tokens` your callers send. This turns on the reservation check.
- `--tpd TOKENS`: the account's Cross-Model Max Tokens Per Day quota for the Region the metrics come from (Service
  Quotas). This turns on the daily findings. Daily totals are reported without it.
- `--burndown [MODEL=]RATE`, repeatable: the output burndown from a model's card, used only for a model with no
  `EstimatedTPMQuotaUsage` (the estimate already applies it). Without it, the rates AWS states are used: 10x for GPT-5.6
  Sol, Terra and Luna on `bedrock-runtime` ([token burndown](https://docs.aws.amazon.com/bedrock/latest/userguide/quotas-token-burndown.html)),
  2.5x for Claude Mythos 5, 5.1 and 5.2 (document history, 9 November 2026), matched on the ModelId or inference
  profile ID. Other models count output 1:1, and the `no-estimate` note says so. A bare rate applies to every model
  not in that list.
- `--near PCT` (default 80): peak use at or above this share of the quota is `quota-near`. Throttled minutes below it
  are called out.
- `--emit-queries FILE --models ID,… [--period 60]`: writes the GetMetricData queries (ten per model) and exits.
- `--fail`: exit 3 on an error finding.

## What it reports

Per model, busiest first:

- minutes, requests, throttles and their share of attempts, and client and server errors;
- tokens: input, cache write, cache read and output;
- quota use: the total, peak and p95 per minute, and when the peak came;
- utilization against the quota;
- `impliedOutputBurndown`, which is `(EstimatedTPMQuotaUsage − input − cache write) / output`, and
  `quotaPerToken`, which is the estimate over all counted tokens;
- p50 and p95 of the per-minute TTFT;
- with `--max-tokens`, the peak reservation: input plus cache writes plus requests × `max_tokens`.

And for all models together (`daily`):

- quota use per UTC day: the total, its share of `--tpd`, whether the data covers the whole day (`partial`), the
  minute the running total reached the quota (`ranOutAt`) and `--near` (`nearAt`), and each model's tokens and share,
  largest first;
- the worst rolling 24 hours (`rolling24h`), wherever they start, and whether the data covers 24 hours at all.

AWS's pages read for this do not say when the daily quota resets. A day over the quota by the UTC calendar is an error.
24 hours over it across midnight is a warning: it throttles only if the window rolls.

```bash
aiinfra hybrid bedrock-quota --metrics us-east-1-week.json --tpd 2000000000 --quota 4000000
```

| id | severity | when |
| --- | --- | --- |
| `quota-exceeded` | error | peak estimated use per minute at or over the quota |
| `reservation-over-quota` | error if requests were throttled, else warning | with `--max-tokens`, a minute's reservations over the quota; gives the largest `max_tokens` that fits that minute and its average output, or says the quota itself must grow |
| `daily-quota-exceeded` | error | with `--tpd`, a UTC day's use by every model at or over the quota; when it ran out and the three largest models |
| `quota-near` | warning | peak at or over `--near` |
| `daily-quota-rolling` | warning | with `--tpd`, no UTC day over the quota but 24 hours across midnight are |
| `daily-quota-near` | warning | with `--tpd`, a UTC day at or over `--near` of the quota |
| `throttled` | warning | any throttles; says how many throttled minutes were under `--near` (the reservation, not the settled use) |
| `output-burndown` | info | the implied output burndown is 1.5x or more |
| `client-errors` | info | client errors, which include requests refused for a service quota and are not counted as throttles |
| `no-estimate`, `no-cache-write`, `no-quota` | note | a metric or quota missing, and what that does to the numbers |
| `daily-partial` | note | with `--tpd`, the data covers less than 24 hours: daily use is a lower bound |

The verdict is `over_quota`, `throttled`, `near_quota` or `ok`. `--json` gives `kind: aiinfra.hybrid.bedrock-quota`,
`verdict`, `counts`, `models`, `daily`, `findings` (each with its AWS source), `skipped` and `scope`.

## Trade-offs, assumptions, caveats

- **Reservations are not published.** The reservation check is an upper bound: it assumes every request of a minute is
  in flight at once with the `max_tokens` you give. Requests that finish within the minute give tokens back sooner.
  Treat the suggested `max_tokens` as a ceiling to test, not a value to set blind. A caller-specific `max_tokens` is not
  visible in CloudWatch.
- **The burndown is implied, not looked up.** It comes from AWS's own estimate, so it needs `EstimatedTPMQuotaUsage`.
  Without `CacheWriteInputTokenCount` it is an upper bound. Without the estimate, quota use is counted 1:1 and
  understates any model with a burndown.
- **Quotas are yours to give.** Service Quotas names quotas by model and inference type, not by `ModelId`. A
  cross-Region inference profile uses the cross-Region quota.
- **The daily quota is per account and Region, across every model.** The metrics carry no account or Region, so the
  input is taken as one of each: run it once per Region, with every model's metrics. A model missing from the input is
  missing from the day's total. A cross-Region inference profile is counted in the Region it is called from.
- **When the day resets is not stated** in the AWS pages this was built from (the quotas page itself was not read).
  Both the UTC calendar day and the worst rolling 24 hours are reported; only the first is an error.
- **Five-minute or hourly periods** are spread evenly over their minutes. Daily totals are exact; `ranOutAt` is then
  only as precise as the period.
- **The stated burndown rates are matched by name** on ModelIds AWS has not listed here. Check the model card and pass
  `--burndown` when the name differs. With `EstimatedTPMQuotaUsage` the table is not used.
- **`bedrock-mantle`** (separate input and output quotas, no burndown) is not checked.
- **Offline.** It never calls AWS. You run the `get-metric-data` command.
