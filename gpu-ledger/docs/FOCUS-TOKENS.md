# What each model's tokens cost, per provider: FOCUS 1.5

FOCUS 1.5 ([ratified December 2026](https://www.finops.org/insights/introducing-focus-1-5/)) adds AI model billing.
A usage row's `SkuPriceDetails` can now say which model it is (`ModelDeveloper`, `ModelFamily`, `ModelId`,
`ModelVersion`), which way the tokens went (`TokenDirection`: input or output) and what the cache did with them
(`TokenCacheAction`: read from cache, written to cache, not cached). Counts such as tokens get units of their own, and
a cached token is counted once when the provider reports it on its own row.

With those properties, every provider's FOCUS export says what one model's tokens cost there. A gateway such as
AWS's Bedrock Gateway shows spend by model, token type and identity, but only for the traffic through it.
`gpu-ledger focus-tokens` gives the same view across every provider's FOCUS export and the AI gateway's (LiteLLM's
export follows FOCUS 1.5 since v1.112.0), in one place and vendor-neutral:

- per model and provider: input, output, cache-read and cache-write tokens and their cost, the effective price per
  million tokens of each, the cache-read share of input, and what cache reads saved;
- the same model at more than one provider: the spread and the cheapest ("Llama 3.3 70B output costs $0.72/M on AWS
  and $1.20/M on Google Cloud");
- the top spenders by provider, principal (`PrincipalId`) or allocated service (`AllocatedServiceName`);
- what the files leave unattributed, and the data-quality problems that would make the rates wrong.

```bash
gpu-ledger focus-tokens --bill aws-focus.csv,gcp-focus.json --gateway litellm-focus.csv
gpu-ledger focus-tokens --bill aws-focus.csv --by principal --top 20 --cost effective --from 2026-12-01 --to 2027-01-01
gpu-ledger focus-tokens --gateway litellm-focus.csv --format md          # markdown; --json for agents
aiinfra ledger focus-tokens …                                             # the same, from the aiinfra entry point
```

Try it on the examples in [`examples/focus/`](../examples/focus/) (`tokens-aws.csv`, `tokens-gcp.json`,
`tokens-litellm.csv`). They are synthetic, built by hand from the FOCUS 1.5 column definitions, with made-up prices:
an AWS bill, a Google Cloud bill that names the provider in the deprecated `ProviderName`, and a LiteLLM export. One
model (Llama 3.3 70B) is served by both clouds. The command only reads files and calls no API. Over MCP it is
`run_command` with `ledger focus-tokens`.

## What it reads

- **The bills (`--bill`).** These are the FOCUS cost-and-usage exports of AWS, Google Cloud, Azure, or a model
  provider you pay directly.
- **The gateway (`--gateway`).** This is LiteLLM's FOCUS export (`FOCUS_FORMAT=csv`; Parquet is not read) or another
  gateway's.

You need at least one of the two. Both take CSV, JSON (an array, or an object with `rows` or `items`) or JSON lines.
The file reading is `focus-reconcile`'s.

| What | Column(s) |
| --- | --- |
| provider | `ServiceProviderName`, else `ProviderName` (deprecated in FOCUS 1.3; a note says how many rows used it) |
| cost | `BilledCost`, or `EffectiveCost` with `--cost effective` (after amortized commitments and discounts). One column for every row: a row without it is skipped and counted, never filled from the other |
| period | `ChargePeriodStart`, cut into UTC days; `--from DAY` and `--to DAY` keep `from ≤ day < to` |
| charge category | `ChargeCategory`: only `Usage` rows are token usage. `Tax`, `Credit`, `Adjustment` and `Purchase` rows are listed and left out of every rate. A row without the column (LiteLLM leaves it out) is read as Usage |
| model and tokens | `SkuPriceDetails` (a JSON string or an object): `ModelDeveloper`, `ModelFamily`, `ModelId`, `ModelVersion`, `TokenDirection`, `TokenCacheAction`. Property names match in any case |
| token count | `ConsumedQuantity` in `ConsumedUnit`; when `ConsumedUnit` is empty, `PricingQuantity` in a token `PricingUnit` |
| who | `PrincipalId`, `AllocatedServiceName` (for `--by`) |
| currency | `BillingCurrency`; nothing is converted |

`RequesterDetails` is never read. FOCUS 1.5 says it may hold personal data, so it is never printed, in any format.
`PrincipalId` and `CredentialId` can identify people too (a gateway often puts an email in `PrincipalId`).
`CredentialId` is not read; `PrincipalId` is printed only as a group with `--by principal`.

### The values read

| Property | Read as | Spellings accepted (any case; spaces, `_` and `-` are the same) |
| --- | --- | --- |
| `TokenDirection` | input | `Input`, `Inputs`, `In`, `Prompt`, `Input Tokens`, `Prompt Tokens` |
| | output | `Output`, `Outputs`, `Out`, `Completion`, `Output Tokens`, `Completion Tokens` |
| `TokenCacheAction` | read from cache | `Read`, `Reads`, `Cache Read`, `Read From Cache`, `Cached Read`, `Cached`, `Cache Hit`, `Hit` |
| | written to cache | `Write`, `Writes`, `Cache Write`, `Written To Cache`, `Write To Cache`, `Written`, `Cache Creation`, `Creation` |
| | not cached | `None`, `Not Cached`, `No Cache`, `Uncached`, `Cache Miss`, `Miss` |
| `ConsumedUnit` | tokens × n | `Tokens`, `Token`, `1K Tokens` (× 1,000), `1M Tokens` (× 1,000,000), `<n> Tokens` such as `1000 Tokens` or `1,000,000 Tokens`, `2.5K Tokens` |

Each token row lands in one bucket:

| `TokenDirection` | `TokenCacheAction` | Bucket |
| --- | --- | --- |
| input | not cached, or absent | input (uncached) |
| input, or absent | read | cache read |
| input, or absent | write | cache write |
| output | not cached, or absent | output |
| anything else: an unrecognized value, no direction and no cache action, a cache read or write on an output row | | unknown: counted, outside every rate, and a finding |

A cache row without a direction is read as input, because caches hold input tokens.

## What it reports

**Per model and provider.** Models are matched on `ModelId`, case-insensitively, and providers on their name.
LiteLLM's provider names land on the bill's providers the way `focus-reconcile` maps them (`bedrock` → AWS,
`vertex_ai` → Google Cloud, `azure` → Microsoft; `--map gatewayProvider=BillProvider` for others), so the gateway's
`bedrock` and the bill's `AWS` are one provider. For each:

- tokens and cost for input (uncached), cache read, cache write and output, plus unknown;
- `perMillion`: the cost per million tokens of each bucket (cost ÷ tokens), or none without tokens;
- `cacheReadShare`: cache-read tokens over all input tokens (uncached, read and written);
- `cacheSavings`: cache-read tokens × (uncached input rate − cache-read rate). It is computed only when both rates
  are observed for that model at that provider; otherwise it says why not (no cache reads, or no uncached input to
  compare with);
- the cost of the model's rows that are not metered in tokens (provisioned throughput hours, a request count) is
  in its total, not in its rates.

**Same model, different provider.** For each `ModelId` served by more than one provider in one currency, each
bucket's rates side by side, cheapest first, with the ratio of the highest to the lowest, the cheapest provider for
input and for output, and `atCheapest`: what the same tokens would have cost less at the cheapest observed rate of
each bucket. These are the rates the files show, after whatever discounts they carry: not quotes, and not a
promise that the cheaper provider has the capacity or the same latency. A provider that spells the `ModelId`
differently (`anthropic.claude-…` on Bedrock, `claude-…@date` on Vertex AI) is a different model here.

**Top spenders (`--by`).** `provider` (the default), `principal` (`PrincipalId`) or `service` (`AllocatedServiceName`):
cost, tokens and the top models of each, highest first, `--top` of them (10). Cloud bills seldom carry a
`PrincipalId`; the gateway's rows do.

**Bill and gateway.** When a bill already has a provider-day-model, the gateway's rows for it are the same spend
priced again: they are left out and counted (`gateway-duplicate`). The gateway's rows for anything no bill has
(direct OpenAI or Anthropic keys, days the bill has not reached) count. To compare the gateway's prices with the
bill's, use [`focus-reconcile`](FOCUS-RECONCILE.md).

## Findings

Findings come worst first, each with counts and an action:

| Finding | Level | What it means |
| --- | --- | --- |
| `currency-mismatch` | error | one model at one provider in more than one currency: no rates |
| `no-ai-properties` | warning | model spend without a `ModelId` (a pre-1.5 export, or a provider that does not fill the properties): the unattributed token spend, per file. A row counts as model spend when it is metered in tokens, has a token property, comes from the gateway, or its `ServiceName` is a model service (Bedrock, Vertex AI, OpenAI, Foundry…); other rows (EC2) are other spend |
| `non-token-unit` | warning | a row with `TokenDirection` or `TokenCacheAction` metered in something other than tokens (`Requests`, none): in the model's cost, not its rates |
| `unrecognized-token-values` | warning | `TokenDirection` or `TokenCacheAction` values not in the table above, or a token row with neither; the values and their counts |
| `possible-double-count` | warning | the FOCUS 1.5 count-once rule: one provider-day-model has an input row with no `TokenCacheAction` and separate cache rows. If the input row includes the cached tokens, they are counted twice and the uncached rate is too low. An input row marked `Not Cached` is not flagged |
| `bad-sku-price-details` | warning | `SkuPriceDetails` that is not a JSON object |
| `gateway-duplicate` | note | gateway rows a bill already has, left out |
| `gateway-over-unattributed-bill` | note | gateway rows on provider-days where a bill has model spend without AI properties: the same spend twice |
| `non-usage` | note | Tax, Credit and other non-Usage rows, by category |
| `deprecated-provider-column` | note | rows naming the provider only in `ProviderName` |
| `no-charge-category` | note | rows without `ChargeCategory`, read as Usage |
| `skipped` | note | rows without the cost column or a `ChargePeriodStart` |
| `nothing-to-report` | note | no usage row carries a `ModelId` |

The totals add up to the files: model spend attributed to a model, unattributed, not usage, other services, and
gateway rows left out.

## Output

`--json` (or `--format json`) gives `cost`, `costColumn`, `by`, `from`, `to`, `currencies`, `files`, `models`,
`comparisons`, `groups`, `totals`, `findings` and `doubleCount`. `--format md` writes markdown tables. Errors exit 1
(with `{"error": …}` under `--json`); findings do not change the exit code.

## Limits

- **Synthetic examples only.** The examples follow the FOCUS 1.5 column definitions; no provider's real FOCUS 1.5
  export has been run through it yet. Providers may spell `TokenDirection` and `TokenCacheAction` values differently
  until their exports settle: a new spelling shows up as `unrecognized-token-values`, not as a wrong rate.
- **Parquet is not read.** Export CSV.
- **ModelId must match exactly** (in any case) for the cross-provider comparison.
- **One cost column.** Mixing BilledCost on one file and EffectiveCost on another would compare different things.
- **The double-count check cannot tell** whether a combined input row includes the cached tokens; it flags the
  pattern for you to check with the provider.
- **No currency conversion.**
