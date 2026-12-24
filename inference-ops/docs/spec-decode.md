# spec-decode: tune speculative decoding from what the engine measured

Speculative decoding is usually set once (`num_speculative_tokens: 3`, say) and never revisited. The right number
depends on two things that change in production: how often the drafter's tokens are accepted on *your* traffic, and
how busy the replica is. At small batches the extra positions are almost free and speculation multiplies decode
speed; past the ridge batch they cost compute, and the same setting slows decoding down. This command reads the
acceptance vLLM measured, per draft position, and tells you the k that is fastest at the batch you actually run, and
the load above which to turn speculation off.

```bash
# two scrapes of /metrics, any time apart: the counter increase between them
aiinfra inference spec-decode --metrics before.prom --metrics after.prom --model llama33-70b --gpu H100 --tp 4 --method eagle3

# or from Prometheus, over the last hour, for one model
aiinfra inference spec-decode --prom http://prometheus:9090 --select 'model_name="llama-3.3-70b"' --window 1h --model llama33-70b --gpu H100 --tp 4

# a Prometheus behind auth (managed Prometheus, an auth proxy): the bearer token from an environment variable
PROM_TOKEN=… aiinfra inference spec-decode --prom https://prometheus.example --prom-token-env PROM_TOKEN --select 'model_name="llama-3.3-70b"'

# or plan before deploying, from an acceptance curve (position 0 first)
aiinfra inference spec-decode --accept 0.8,0.6,0.45 --batch 64 --model llama33-70b --gpu H100 --tp 4
```

`--select` takes label equality matchers, comma-separated: `model_name="llama-3.3-70b"`, `model_name='…'` or
`model_name=llama-3.3-70b`. `!=`, `=~`, `!~` and anything it can't read are refused (exit 2), since a skipped matcher
would measure every model on the server together; values are escaped when written into the PromQL.

`--kv-prec` is the KV cache precision the engine runs (vLLM's `--kv-cache-dtype`): `bf16` (the default) or `fp8`, in
any case. It sets the KV bytes each decode step reads, which moves the ridge batch. Anything else is refused (exit 2)
rather than planned as one of the two.

## What it reads

| Metric (vLLM V1) | Use |
|---|---|
| `vllm:spec_decode_num_drafts_total` | drafts proposed |
| `vllm:spec_decode_num_accepted_tokens_per_pos_total{position}` | drafts whose first *i*+1 tokens were all accepted |
| `vllm:num_requests_running` | the batch (running sequences per replica), unless `--batch` is given |

The ratio of the two counters is the cumulative acceptance curve *c<sub>i</sub>*, the per-position vector vLLM
documents. It never rises with *i*: rejection sampling stops at the first rejected token.

## Method

With *k* draft tokens a verification step yields *E(k)* = 1 + Σ<sub>i&lt;k</sub> *c<sub>i</sub>* tokens. Its cost,
at batch *B*:

- memory time *T<sub>m</sub>(B)* = (weights + *B* × KV bytes per sequence) / achieved HBM bandwidth;
- compute time *T<sub>c</sub>(B)* = *B* × (2 × active parameters + attention FLOPs at the context length) / achieved FLOPs;
- *T(k, B)* = max(*T<sub>m</sub>*, (*k*+1) × *T<sub>c</sub>*) + *k* × *d* × *T(0, B)*, where *d* is one draft token's cost relative
  to a decode step.

The speedup over plain decoding is *E(k)* × *T(0, B)* / *T(k, B)*. Weights, KV bytes and FLOPs come from the Inference
Sizer's catalog, and the achieved fractions of bandwidth and FLOPs are the sizer's (`effDecodeBW`, `effDecodeComp`),
so the ridge batch here agrees with `aiinfra sizer`.

The draft cost *d* defaults by `--method`: an n-gram or suffix lookup is nearly free (0.5%); an EAGLE or MTP head is
about one transformer layer and the LM head (1.5 / layers, at least 2%); a separate draft model costs its weight
bytes over the target's. Measure and pass `--draft-cost` when you know better.

Positions past the measured *k* are extrapolated with the conditional acceptance of the last measured positions
(*c<sub>i</sub>* / *c<sub>i−1</sub>*), and marked with `*`. A recommendation that relies on them says "try", not "set":
confirm it with `aiinfra fleetops shadow` or a canary before rolling it out.

## Reading the result

- **keep / change / try**: the k with the highest speedup at the measured batch.
- **disable**: no k gains more than 5% at this batch. The note gives the batch below which speculation still pays,
  so you can turn it off by load (the engine's disable-by-batch-size option where it has one, or a separate pool)
  rather than everywhere.
- **pays up to batch**: per k, the largest batch at which it still beats plain decoding. With long contexts the KV
  reads keep decoding memory-bound at any batch, and this reads "any".

`--fail-on-change` exits 3 when the recommendation differs from the current k, for a scheduled check in CI.

## Limits

The step model leaves out scheduler and sampler overheads, so absolute speedups read high; the ranking of k and the
crossover batch are what to act on. Acceptance depends on the traffic: measure per model and, where traffic differs
(code, chat, tool calls), per pool. Tree-based drafting (several candidates per position) is not modeled.
