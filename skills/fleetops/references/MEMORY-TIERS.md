# KV-cache memory tiers

Long prompts, agents and multi-turn chat reuse prefixes, so serving stacks keep KV cache after it leaves the GPU. It goes to host DRAM, to DRAM memory servers (Mooncake Store, LMCache servers, Infinistore, Redis-like stores), to CXL memory pools and to SSD. A tier that is full, thrashing or slow doesn't fail requests. Its prefixes are recomputed instead, so the cost shows up as TTFT and GPU time on another dashboard.

`fleetops memtier` puts the tiers next to the pools that use them:

```bash
fleetops data import mooncake master-metrics.prom --server mc-master --pool chat,code   # Mooncake master /metrics
fleetops data import lmcache worker-metrics.prom --node gpu-node-7 --capacity-gb 200    # a vLLM worker's /metrics with LMCache
fleetops data import memtier tiers.jsonl                                                # anything else, as JSON lines
fleetops memtier --window 1h
```

```
FULL      mc-master (dram)  940 GB of 960 GB used, 2% free, 2 segment(s)
          2 failed allocation(s)
          fullest segment gpu-node-1:12345 (gpu-node-1): 1% free
          pool chat: TTFT p99 1.80 s, GPU KV 97% used
          → add memory or segments to mc-master (dram), or lower what each pool offloads to it
            why: 2% free of 960 GB, 2 put(s) failed to allocate; pools chat recompute what it can't hold
```

Import two snapshots or more, so counters have a window to grow in.

## Verdicts, worst first

| Verdict | When | Do |
|---|---|---|
| unhealthy | the tier reports `healthy = 0` (LMCache `lmcache_is_healthy`) | check the cache process and its path from the GPU nodes |
| full | puts failed to allocate in the window, or less than 5% is free (`--full-at`) | add memory or segments, or lower what each pool offloads |
| thrashing | more than half its capacity was evicted in the window and the hit rate is under 50% (or unknown) | add capacity, or keep only the prefixes that are reused |
| slow | slow reads (LMCache `num_slow_retrieval_by_time`) or ping errors to a remote backend grew | check the network path (fabric ports, NIC) and the server's load |
| near-full | less than 15% free (`--near-at`) | plan capacity before evictions cost hits |
| ok / no-data | otherwise / no capacity, hit or eviction figures | |

`--full-at` and `--near-at` are the share of capacity free, from 0 to 1 (0.05 is 5%). `--window` takes a duration such as 90s, 30m, 6h or 2d, and `--from`/`--to` a time, a date or epoch seconds. A value it can't read is exit 2 naming the flag, not a report on another window or threshold.

The hit rate comes from hit tokens over requested tokens (LMCache). For Mooncake it is 1 − failed / all replica-list lookups, where a failed lookup is mostly a key that isn't there.

## Which pools depend on a tier

A pool depends on a tier when:
- its records name the pool: `--pool` on import, or `pool` / `pools` in JSON lines;
- or the pool is placed on a node the tier's records name: a Mooncake segment's host, or the GPU node an LMCache worker runs on. Placements come from `k8s-pods`, `dra` or Slurm, so a pod that mounted its DRAM into Mooncake is joined to its pool without configuration.

The pool's latest TTFT p99 and GPU KV usage come from its `serving` records.

## What each source gives

- **Mooncake Store master** (`/metrics` on the admin port, 9003 by default). The cluster DRAM tier: `master_total_capacity_bytes`, `master_allocated_bytes`, keys, active clients, evictions, evicted bytes, `master_put_start_alloc_failures_total`, and replica-list lookups and failures. One record per mounted segment (`segment_*`). NVMe-oF (`master_total_nof_capacity_bytes`, `nof_segment_*`) becomes the `ssd` tier, and a DFS tier becomes `dfs` when it is mounted. A `mooncake_` prefix on the names is accepted.
- **LMCache** (on the vLLM worker's `/metrics` with `PROMETHEUS_MULTIPROC_DIR` set). One record per worker for its local CPU cache: `local_cache_usage`, requested and hit tokens, `local_cpu_evict_count`, slow retrievals and health. LMCache doesn't publish the configured size, so pass `--capacity-gb`. When a remote backend is in use, a `remote` record holds its usage, read and written bytes, ping errors and ping latency.
- **Anything else** (a CXL pool, a Redis or Infinistore tier, a memory appliance): JSON lines of `memtier` records, or `fleetops data import custom --map` with `kind: memtier` ([CUSTOM-SOURCES.md](CUSTOM-SOURCES.md)).

`fleetops data import bundle` recognizes Mooncake and LMCache metrics files by content. A vLLM worker's file that also has `vllm:` metrics imports as `vllm`, so import it again as `lmcache` for the tier.
