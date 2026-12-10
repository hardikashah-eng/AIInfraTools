# The bill against the gateway: FOCUS reconciliation

Managed-model spend shows up twice. The cloud bill has it as the provider charged it: Amazon Bedrock, Vertex AI,
Azure OpenAI or Foundry, per SKU and day. The AI gateway has it as it priced each request, per key, user and model.
LiteLLM writes that second view as a FOCUS export too. Both files are FOCUS, so they get loaded into the same
table, and the model spend is counted twice.

The two exports also name the provider in different columns. FOCUS 1.3 added `ServiceProviderName` and
`HostProviderName` and deprecated `ProviderName` and `PublisherName`. LiteLLM's export follows the FOCUS 1.5 release
candidate. Since LiteLLM v1.112.0 it no longer writes `ProviderName` or `PublisherName`, and it puts its own provider
name (`bedrock`, `vertex_ai`, `azure`, …) in both new columns. A cloud export that still uses the older columns, such
as Google's, does the opposite. So a report grouped on one column silently drops the files that only have the other.

`gpu-ledger focus-reconcile` compares the two exports and writes one allocation that counts the spend once.

```bash
gpu-ledger focus-reconcile --bill aws-focus.csv,gcp-focus.json --gateway litellm-focus.csv
gpu-ledger focus-reconcile --bill aws-focus.csv --gateway litellm-focus.csv --emit allocation.csv
gpu-ledger focus-reconcile … --period month --tolerance 0.1 --map my_bedrock_proxy=AWS --json
aiinfra ledger focus-reconcile …                       # the same, from the aiinfra entry point
```

Try it on the examples in [`examples/focus/`](../examples/focus/). They are synthetic: an AWS bill in FOCUS 1.3 columns,
a Google Cloud bill with the older columns, and a LiteLLM export. It only reads files and calls no API.

## What it reads

- **The bills (`--bill`).** These are the FOCUS cost-and-usage exports of AWS, Google Cloud and Azure, or of a model
  provider you pay directly.
- **The gateway (`--gateway`).** This is LiteLLM's FOCUS export. Set `FOCUS_FORMAT=csv`, because Parquet, LiteLLM's
  default, is not read.

Both take CSV, JSON (an array, or an object with `rows` or `items`) or JSON lines.

Columns are read across FOCUS versions:

| What | Column(s) |
| --- | --- |
| provider | `ServiceProviderName`, else `ProviderName` |
| host | `HostProviderName`, else `PublisherName` |
| cost | `BilledCost` (and `EffectiveCost` when present, split the same way) |
| period | `ChargePeriodStart`, cut into UTC days (or months) |
| service | `ServiceName`, `ServiceCategory` |
| caller (gateway) | `PrincipalId`, `CredentialId` |
| model (gateway) | `SkuPriceDetails.ModelId`, else the part of `SkuId` after `provider/` |

A row with no cost or no charge period is skipped and counted.

## How the two are matched

The gateway's provider names land on the bill's providers like this:

| Gateway (LiteLLM) | Bill provider | Bill services compared |
| --- | --- | --- |
| `bedrock`, `bedrock_converse`, `sagemaker`… | AWS (`AWS`, `Amazon Web Services`) | `ServiceName` matching Bedrock or SageMaker |
| `vertex_ai…`, `gemini` | Google Cloud (`Google Cloud`, `Google`) | Vertex AI, Gemini, Generative Language |
| `azure`, `azure_ai` | Microsoft (`Microsoft`, `Azure`) | OpenAI, Foundry, Cognitive Services, AI Services |
| anything else (`openai`, `anthropic`…) | the same name, compared case-insensitively | every row of that provider's bill |

Use `--map gatewayProvider=BillProvider` (comma-separated for more than one) when a gateway provider bills under
another name.

The rest of the bill is left out of the comparison and reported, so the totals add up. Other "AI and Machine
Learning" services, such as Rekognition or Textract, are listed separately: a gateway does not route them.

Each provider is compared per UTC day (`--period month` when the two sides cut days in different time zones). Only
the days both sides have are compared. A day on one side only is listed as *not compared*, never as zero. This
happens, for example, when the bill has not yet posted yesterday. When one provider has more than one currency
across the two sides, it is an error for that provider. Nothing is converted.

For each compared day:

- **overlap** is min(bill, gateway): what a plain union counts twice;
- **unattributed** is bill − gateway when positive: spend that never went through the gateway, from direct SDK or
  console use or keys the gateway does not hold;
- **gateway over the bill** is gateway − bill when positive. Past `--tolerance` (default 5%), the gateway's price card
  is above what was charged, through private pricing, discounts, batch, or provisioned throughput billed as a
  commitment rather than per token.

## Findings

Findings come worst first, each with one action:

| Finding | Level | Action |
| --- | --- | --- |
| `currency-mismatch` | error | compare that provider in one currency |
| `double-count` | error | keep the bill as the cost; use the gateway only to allocate it (`--emit`) |
| `unattributed` | warning at 20% or more of the compared bill, else note | find the callers that bypass the gateway |
| `gateway-excess` | warning | update the gateway's price card; until then its costs are list-price estimates |
| `provider-column-drift` | warning | group on `COALESCE(ServiceProviderName, ProviderName)` |
| `no-provider-column` | warning | a gateway file that names no provider |
| `unmatched-provider` | note | add that provider's bill, or `--map` it |
| `not-compared` | note | export the same window, or compare by month |
| `other-ai-services` | note | out of scope, listed so the totals add up |

The totals are:

- the plain union;
- what it counts twice;
- the gateway's pricing above the bill;
- the deduplicated figure: the bill's model spend plus what only the gateway saw (periods the bill has not reached,
  and providers with no bill).

## The allocation (`--emit`)

The bill stays the cash. Each model row of the bill is split across the gateway's callers for its provider and day.
A caller is one (`PrincipalId`, `CredentialId`, model) group. The split is in proportion to their gateway cost,
scaled to the bill. What the gateway does not cover becomes one `unattributed` row. A bill row on a day the gateway
has no data for stays whole, as `no-gateway-data`.

Amounts are split in millionths with the largest remainder, so the rows of each bill row add up to it exactly, and
the file adds up to the bill's model spend.

| Column | Value |
| --- | --- |
| `BillingCurrency`, `ChargePeriodStart`, `ChargePeriodEnd`, `ServiceName`, `ServiceCategory`, `SkuId` | from the bill row |
| `ServiceProviderName`, `HostProviderName` | from the bill row, whichever FOCUS version it used |
| `BilledCost`, `EffectiveCost` | this caller's part |
| `x_AllocationSource` | `gateway`, `unattributed` or `no-gateway-data` |
| `x_GatewayProvider`, `x_PrincipalId`, `x_CredentialId`, `x_Model` | the caller |
| `x_AllocationShare` | the share of the bill row |
| `x_BillFile` | the bill file the row came from |

The allocation uses `x_` columns. It does not claim FOCUS 1.3's `Allocated*` columns, whose method the provider
defines.

## Limits

- **Parquet is not read.** Export CSV.
- **Bedrock's other features are compared too.** The AWS mapping compares every Bedrock and SageMaker line. That
  includes provisioned throughput, Knowledge Bases and SageMaker training. Narrow the bill file first when the gateway
  covers only on-demand inference.
- **Requests, not tokens.** LiteLLM's export has one row per day, key and model, metered in requests. The split
  follows the gateway's cost, not its tokens.
- **Taxes and credits.** These are in `BilledCost` on the bill side. A credit larger than a day's usage is left
  unattributed, not given to a caller.
- **Gateway → bill provider mapping.** This is a fixed list plus `--map`. A new LiteLLM provider prefix lands as
  `unmatched-provider` until it is mapped.
