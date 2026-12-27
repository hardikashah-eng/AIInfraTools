# harness-ledger economics --opencost: pool a model's namespaces by the tokens each price prices

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`harness-ledger economics --opencost FILE|URL --opencost-model NAME` reads OpenCost's `/inferenceCost/total` answer.
When the model runs in several namespaces, `pick()` in `harness-ledger/src/opencost.mjs` pools their rows into one
price. On main it weighted every field by the row's `promptTokens + generationTokens`:

```js
const w = r => (r.promptTokens || 0) + (r.generationTokens || 0) || 1;
… input: avg('input'), output: avg('output'), cacheSavings: avg('cacheSavings')
```

OpenCost's prices are per the tokens of their own phase. In the `/inferenceCost/total` example in OpenCost's
inference cost docs (kept as `harness-ledger/tests/fixtures/opencost-inference-total.json`), `inputCost` 28.40 ≈
`inputCostPerMillionTokens` 2.37 × 12M `promptTokens`, and `outputCost` 14.10 = `outputCostPerMillionTokens` 4.70 × 3M
`generationTokens`. `cacheSavingsFraction` is the share of prompt tokens served from cache (how this module already
reads it: `toSelfHostPrice` turns the per-delivered-token input price into a per-prefilled-token one with it).

So two namespaces with different prompt/generation mixes were pooled at the wrong prices. Reproduced on main:

| namespace | input $/M | output $/M | prompt | generation | cache share |
|---|---|---|---|---|---|
| chat | 1 | 10 | 1M | 9M | 0.5 |
| rag | 3 | 20 | 9M | 1M | 0 |

| | main | pooled cost ÷ pooled tokens |
|---|---|---|
| input $/M prompt | 2.00 | 2.80 ($28 / 10M) |
| output $/M generation | 15 | 11 ($110 / 10M) |
| cache share | 25% | 5% (0.5M / 10M) |
| $/M prefilled | 2.67 | 2.95 ($28 / 9.5M) |

`economics --demo --days 30` with that file prints "its own cache hit 25%", $1.62 a month self-hosted, on main, and
"5%", $1.68, with the fix. The skew grows with how different the namespaces' mixes are.

## Change

- Input price and cache share are weighted by `promptTokens`; output price by `generationTokens`.
- With those weights, `input / (1 − cacheSavings)` is exactly Σ inputCostᵢ / Σ prefilledᵢ, the pooled input cost over
  the pooled prefilled tokens, since Σ pᵢ·inᵢ / Σ pᵢ(1 − fᵢ).
- A row with no (or zero) tokens of a phase adds nothing to that phase's price. When no row has any, every row weighs
  the same; that is the `--opencost-prom` path, whose gauges carry no token counts, and it is unchanged.
- A row with no cache share still counts as 0, as `toSelfHostPrice` reads a single row with none.

## Not changed

- The single-namespace path, the Prometheus path's equal weights, and the `--json` shape (`selfHost` fields are the
  same; their values move when several namespaces are pooled).

## Trade-offs and assumptions

- That `cacheSavingsFraction` is a share of prompt tokens is how this module already uses it; OpenCost's docs example
  does not give the cached token count to check it against.
- A namespace with no cache share counted as 0 makes the pooled per-prefilled price lower (self-hosting looks a little
  cheaper) than averaging only the namespaces that report one would. Kept, so one namespace and several read a missing
  share the same way.
