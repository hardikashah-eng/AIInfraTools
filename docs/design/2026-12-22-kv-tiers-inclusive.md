# kv-tiers: inclusive node tiers hold the largest tier, not the sum

Date: 2026-12-22. Status: draft PR.

## Problem

`serve` (inference-ops/src/kv-tiers.mjs) decides which node-local tier serves a block read from its LRU stack distance
*d*. Its comment and `inference-ops/docs/kv-tiers.md` both say the tiers "act as one inclusive LRU", but the cut-offs
were cumulative sums: HBM when *d* < *C*<sub>gpu</sub>, DRAM when *d* < *C*<sub>gpu</sub> + *C*<sub>cpu</sub>, NVMe
when *d* < *C*<sub>gpu</sub> + *C*<sub>cpu</sub> + *C*<sub>nvme</sub>. Sums are what an exclusive hierarchy (a swap
space, where a block moves down only when the tier above evicts it) holds. In an inclusive one, every block in HBM is
also in DRAM, so the node holds max(*C*<sub>t</sub>) distinct blocks.

What the engines it models do:

- **vLLM's offloading connector** stores KV "following KV data computation", asynchronously, so the copy is made while
  the running request still holds the block on the GPU ([vLLM blog, 2026-01-08](https://vllm.ai/blog/2026-01-08-kv-offloading-connector), read
  2026-12-22).
- **LMCache** writes disk and remote from its CPU copy ("Spawn async disk write task", "Spawn async remote upload
  task", [architecture](https://docs.lmcache.ai/developer_guide/architecture.html)); its local-storage page says CPU
  offloading "can only store a subset of the disk KV cache", and a prefetch to CPU leaves the copy on disk
  ([local storage](https://docs.lmcache.ai/zh_CN/kv_cache/storage_backends/local_storage.html), Chinese page, our
  translation; read 2026-12-22).
- **NVIDIA Dynamo KVBM** offloads G1→G2 by a D2H copy and G2→G3 "on registered host blocks"
  ([KVBM design, v1.1.1](https://docs.nvidia.com/dynamo/v1.1.1/design-docs/component-design/kvbm-design), read
  2026-12-22). The page doesn't state whether the source block is freed; a copy of an active block leaves it in G1
  until G1 evicts it, which is inclusive.

So the wording was right and the arithmetic wrong. On the example trace (Qwen3 32B on one H100, 31.2 GB of HBM for KV,
2 replicas, affinity) the CPU sweep read 87.5% at 32 GB of DRAM and recommended 32 GB; inclusive, 32 GB of DRAM
barely exceeds HBM and reads 82.04%, exactly HBM alone, and the knee is 64 GB.

## Change

`localReach(cap)` returns the running maximum `[C_gpu, max(C_gpu, C_cpu), max(C_gpu, C_cpu, C_nvme)]`, and `serve` uses
it as the cut-offs. A block is still served by the fastest tier that holds it; a tier no larger than the ones above it
serves nothing. The shared tier (its own LRU over every replica's stream) is unchanged.

## What moves

Every result with `--cpu-gb` or `--nvme-gb` above zero, or a sweep of `cpu` or `nvme`: hit rate, tokens and share per
tier, prefill tokens/s saved, TTFT saved per request, the knee and the recommendation. Unchanged: HBM alone, the shared
tier, `--ttls`' "every tier unlimited" column (so the FreeInference validation against the release's replay), and the
`--json` shape.

## Trade-offs and assumptions

- Inclusive only, no `--hierarchy exclusive` flag: the three engines the docs name all copy down. An engine run as a
  swap space (or SGLang HiCache with a write-back policy, from memory, not checked) holds more than reported, so the
  tool now errs toward buying more DRAM rather than too little. A flag is easy to add if someone runs one.
- Each tier is modeled as an LRU over the same read stream. In practice a hit served by HBM doesn't refresh the block's
  age in DRAM, so a lower tier's copy is a little staler than modeled; the docs' Limits say so.
- KVBM's docs don't say whether a block leaves the tier it was offloaded from; treating it as inclusive is an
  inference from "copy" and from blocks staying in the active GPU pool.
