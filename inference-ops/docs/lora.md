# lora: place LoRA adapters and set vLLM's LoRA limits from their traffic

One base model with many LoRA adapters (one per customer, per tool schema, per language) is the cheapest way to serve
fine-tuned variants, and the settings that make it work are guessed. `--max-loras` (adapters in one batch) is set
high "to be safe", and every one of those GPU slots is preallocated at `--max-lora-rank` for every wrapped layer, out
of the memory the KV cache would have used. One rank-128 adapter among rank-16 ones makes every slot eight times
bigger. Placement is usually "every adapter on every replica", which makes each replica hold slots for adapters it
rarely sees.

This command takes the adapters' ranks and request rates and works out, for three placements, the slots each replica
needs, the memory they take from the KV cache, the host memory for the adapters waiting in the CPU cache, and the
vLLM flags.

```bash
aiinfra inference lora --adapters adapters.csv --model llama31-8b --gpu H100 --replicas 4
```

`adapters.csv`: `name, rank, rps` (or `requests_per_hour`, `requests_per_day`). Request rates per adapter come from
the gateway (LiteLLM's per-model request counter) or vLLM's per-adapter request metrics. A blank `rank` is 16 and a
blank rate is 0. A row it can't use (no name; a rank that isn't a whole number from 1 to 512, the largest
`--max-lora-rank` vLLM accepts; a rate that isn't a number 0 or above) is an error naming the row (exit 2), so the plan
never covers fewer adapters than the file lists. Empty rows are skipped.

## Method

**Slot size.** A rank-*r* LoRA on a projection of shape (in, out) adds *r* × (in + out) weights. The wrapped
projections are attention (q, k, v, o) and, for dense models, the MLP (gate, up, down), per layer, from the Inference
Sizer's catalog (the MLP width is estimated from the parameter count; MoE models: attention only). Weights are bf16.
A slot is sized at the next rank vLLM accepts (8, 16, 32, 64, 128, 256, 320, 512) above the pool's largest adapter.

**Slots needed.** Requests last *L* seconds (`--duration-s`, default output tokens × TPOT + 0.5 s). An adapter with
request rate λ on a replica is active with probability 1 − e<sup>−λL</sup>; the number active at once is a sum of
such Bernoullis, and `--max-loras` is set at its 99th percentile, so a step rarely holds a request back for want of a
slot. `--max-cpu-loras` holds every adapter the replica serves, so none loads from disk.

**Placements.**

- **spread**: every adapter on every replica (round-robin routing).
- **affinity**: each adapter on as few replicas as its share of the load needs, at least one, packed by load. It
  needs adapter-aware routing (llm-d's inference scheduler, or a gateway rule per adapter).
- **split**: when the largest rank is at least four times the traffic-weighted median, the high-rank adapters are kept
  together on as few replicas as their load needs, and the low-rank ones fill in by load. Only those replicas pay for
  high-rank slots.

The recommendation is split when it at least halves the slot memory of the replicas carrying most traffic, else
affinity when it uses less slot memory than spread, else spread. The per-replica table is the routing map.

## Limits

The activity model assumes Poisson arrivals per adapter; bursty adapters need more slots than this says. Slot memory
follows vLLM's preallocation; other engines (SGLang, LoRAX, S-LoRA-style unified paging) page adapters differently,
and their slots cost less. The MLP width is estimated; for an exact figure, the adapter files' sizes are the truth.
