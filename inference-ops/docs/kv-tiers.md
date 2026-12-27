# kv-tiers: size the KV cache tiers from your own prefix reuse

KV offload (vLLM's native CPU offload, LMCache, llm-d's tiered cache, Mooncake, NIXL-backed stores) lets a replica
keep prefix KV in host DRAM, local NVMe or a shared store instead of recomputing it. The calculators that exist turn a
model and a context length into bytes. They don't answer the question you buy hardware for: *on my traffic, how
much of the prompt each tier would serve, and where adding more stops paying*. That depends on how your requests
reuse prefixes, how far apart in time they do it (agent tool pauses), and how the router spreads sessions over
replicas. This command replays a trace of prefix block hashes through an exact LRU model of the tiers and sweeps the
tier you are sizing.

For the hit rate by cache size alone, and random against prefix-aware routing, `aiinfra harness-ledger mooncake` answers
from the same trace. This command maps that reuse onto real tiers: how much HBM the model leaves for KV on your GPUs,
what each offload tier serves at a size you could buy, whether loading from it beats recomputing, and where the knee is.

```bash
aiinfra inference kv-tiers --trace mooncake.jsonl --model qwen3-32b --gpu H100 --replicas 2 --size cpu
aiinfra inference kv-tiers --trace trace.jsonl --model llama33-70b --gpu H100 --tp 4 --replicas 8 --routing round-robin --size shared --sizes 0,500,1000,2000
```

## Input

Requests with the hashes of their prompt's blocks, in order:
- the Mooncake trace format (`timestamp` in ms, `input_length`, `output_length`, `hash_ids` of 512-token blocks);
- rows `{ t, hash_ids, input_length, output_length, session }`, as the FleetScope converters (`aiinfra convert-trace`)
  and agent traces with `hash_ids` write them;
- FreeInference agent-trace requests (`start_ms`, `end_ms`, `block_ids` of 16-token blocks, `input_tokens`,
  `completion_tokens`, `session`, `model`). The release is Parquet; `validation/public/freeinference_week.py` turns a
  week into these JSON lines with DuckDB (`--group 16` keeps every 16th block id, a 256-token block).

**Block size.** `--block` is the tokens one hash stands for. It comes from the trace when the trace says (a row's
`block_tokens`; 16 for `block_ids`), else 512 as in Mooncake's release. A block size that doesn't fit the prompts
(their tokens per hash off by more than 2×) is reported as a warning: read as 512-token blocks, a 16-token trace makes
every block 32 times too big, so a tier of a given size holds 32 times too few of them (on FreeInference, HBM then
seems to serve 8% of the prompt instead of 96%).

**Cache block.** `--cache-block` replays the trace at the cache's own block or chunk size, a multiple of `--block`.
Chained hashes name their whole prefix, so keeping every *k*-th hash (and the last) is exactly the trace at *k*-times
larger blocks: a 16-token trace at an engine's 256-token chunks. The replay holds every block read in memory; past 20
million (`--max-reads`) it asks for a coarser cache block rather than run out of memory.

**Lifetime.** `--ttl S` gives cached blocks a lifetime: a block also needs its previous read to have completed at most
S seconds before this one arrives, or to be still in flight (its request will write it). That is the lifetime of a
provider's prompt cache (often 5 minutes) or an engine's eviction timer, and the rule the FreeInference release's own
cache replay uses. `--ttls 1,60,300,none` tabulates the hit rate per lifetime, at the tiers given and with every tier
unlimited (the reuse the trace allows at that lifetime). Each entry of `--ttls` and of `--sizes` must be a number of
0 or more (`none` or `inf` for no lifetime in `--ttls`); an empty, unreadable or negative entry exits 2.

**Models.** Identical prefixes are one block by default. `--by-model` keeps each model's blocks apart, since KV isn't
shared across models (on FreeInference, prefixes reused across models are 0.3% of the reads).

## Method

A request reuses a prefix only while every block of it is cached, so block *j* of a request hits at capacity *C*
when the LRU stack distances of blocks 0..*j* are all below *C*; the first miss ends the reuse and the rest of the
prompt is prefilled. Stack distances (the number of distinct blocks touched since the block's last use) are computed
once per stream with Mattson's algorithm and a Fenwick tree, O(*N* log *N*), so any tier size is a lookup.

- **Node-local tiers** (HBM, host DRAM, NVMe) see their replica's stream. `--routing affinity` sends a session (or,
  without session ids, a first block) to one replica, as prefix-aware routing does; `round-robin` scatters them.
  The tiers are inclusive, as the engines run them: vLLM's offloading connector writes a block to CPU once it is
  computed ([vLLM blog, 2026-01-08](https://vllm.ai/blog/2026-01-08-kv-offloading-connector)), LMCache writes disk
  and remote from its CPU copy, so its CPU tier "can only store a subset of the disk KV cache"
  ([LMCache local storage](https://docs.lmcache.ai/zh_CN/kv_cache/storage_backends/local_storage.html)), and Dynamo's
  KVBM offloads by copying device blocks to host and host blocks to disk
  ([KVBM design](https://docs.nvidia.com/dynamo/v1.1.1/design-docs/component-design/kvbm-design)). Each tier then
  holds the most recent *C*<sub>t</sub> blocks, and the node holds the largest tier's worth, not the sum: a block at
  distance *d* is served from HBM when *d* < *C*<sub>HBM</sub>, from DRAM when *d* < max(*C*<sub>HBM</sub>,
  *C*<sub>DRAM</sub>), from NVMe when *d* < the largest of the three. A DRAM tier no larger than HBM serves nothing.
- **A shared tier** (`--shared-gb`) sees every replica's stream, so it catches the reuse that round-robin routing
  scatters.
- **Output tokens** are inserted as fresh blocks: they take room but the trace has no hashes to reuse them by
  (`--no-output-blocks` leaves them out).

HBM left for KV per replica is HBM × 0.9 − weights − the sizer's reserve, from the Inference Sizer's catalog (override
with `--gpu-kv-gb`). Per token, the KV bytes come from the model's shape; prefill time from the active parameters and
attention at the mean prompt length, at the sizer's achieved prefill efficiency; load time from each tier's
bandwidth into the replica (defaults: 25 GB/s per GPU over PCIe, 12 GB/s NVMe, 12.5 GB/s network; `--bw-*` in GB/s,
`--bw-cpu` per GPU like its default, so the replica loads from DRAM at `--tp` times it).

## Reading the result

- **Now**: the share of prompt tokens each tier serves at the sizes you gave, and the net time saved per reused token
  (prefill avoided minus the load). A tier whose load is slower than prefill is reported as such: small models on
  fast GPUs often prefill faster than a network store can deliver.
- **Sweep**: hit rate, prefill tokens per second saved, and mean TTFT saved per request (against no prefix cache) for
  each size of the swept tier. The knee (←) is the smallest size within one point of an unlimited tier.
- **Recommendation**: the knee; or that the reuse needs more than the largest size tried (sweep larger with
  `--sizes`, or share a tier across replicas); or that the tier isn't where the misses are (an unlimited one gains
  less than a point); or that it doesn't pay at all.

## On real data: the FreeInference agent trace

[FreeInference's agent trace](https://github.com/HarvardMadSys/freeinference_agentic_trace) (CC BY 4.0) has 16 weeks
of coding and assistant agents, with each request's prompt as chained 16-token block ids, and the release's own
replay of a prefix cache over them. On the week of 2026-06-07 (6,859 requests in 80 sessions, 42 million 16-token block
reads), `kv-tiers --cache-block 256 --ttls …` against that replay, policy `ttl_only`:

| TTL | 1 s | 10 s | 30 s | 1 min | 5 min | 15 min | 1 h | 1 day | none |
|---|---|---|---|---|---|---|---|---|---|
| FreeInference's replay (16-token blocks) | 47.55% | 80.77% | 89.98% | 92.37% | 96.15% | 97.11% | 97.71% | 98.05% | 98.07% |
| kv-tiers (256-token cache blocks) | 47.50% | 80.67% | 89.87% | 92.26% | 96.02% | 96.99% | 97.58% | 97.92% | 97.94% |

On the week of 2026-05-31 the largest gap over the same TTLs is 0.24 points. The 256-token cache block costs 0.1–0.25
points against 16-token blocks; at 16 tokens the 42 million reads are past what the replay holds in memory.
The providers that report cache reads (89.6% of the calls) read 97.4% of their prompt tokens from cache, about what a
5-minute lifetime gives. The weekly public-data validation re-checks this ([freeinference.md](../../validation/public/freeinference.md)).

## Limits

LRU is an approximation of each engine's eviction policy, and tiers are modeled as inclusive (every tier ages a block
on every read; an engine whose lower tier misses the reads the tier above serves keeps a slightly staler copy there).
An exclusive hierarchy, where a block moves down only when the tier above evicts it (a swap space), holds the sum of
the tiers and would serve more than reported here. TTFT saved assumes the
prefill would have run at the achieved rate with no queueing; under load the saving is larger. A trace from a
different time of day or tenant mix reuses differently: size from your busiest hour.
