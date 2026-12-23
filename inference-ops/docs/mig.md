# mig: pack the small models of an AI stack onto MIG instances

An agent or RAG stack is one large model and a crowd of small ones: an embedder, a reranker, a guard model, a router,
speech-to-text, a summarizer. Each is deployed like the LLM, on a whole GPU, and uses a tenth of it. Multi-Instance GPU
splits an A100, H100, H200 or B200 into up to seven isolated instances with their own memory and compute, so the
crowd can share a few GPUs without noisy-neighbour effects. Working out which profile each model needs and which
combinations fit on a GPU is fiddly, so it rarely gets done. This command does it and writes the layouts.

```bash
aiinfra inference mig --workloads workloads.csv --gpu H100 --price 2.49 --mig-parted-out mig-parted.yaml
```

## Input

`workloads.csv`: `name, replicas, gpu_share`, and either `memory_gb` or a sizer catalog `model` with `concurrency` and
`ctx` (memory = weights + KV for that many sequences of that length + 2 GB). A blank `concurrency`, `ctx` or `kv_prec`
is 8 sequences of 4,096 tokens in bf16; `kv_prec` is `bf16` (also for fp16, the same 2 bytes) or `fp8`, the two
precisions the sizer models. A value the command can't read (`32k`, `abc`, `0`, `fp9`) stops the run with exit 2,
naming the workload, row and column, rather than planning on a default.

`gpu_share` is the share of a whole GPU's compute the workload needs at its peak. Read it from DCGM
(`DCGM_FI_PROF_SM_ACTIVE` at the busiest hour, on the whole GPU it runs on today), and round up.

## Method

- **Profiles.** Per GPU: 1g with one or two memory slices, 2g, 3g, 4g and 7g (on H100: 1g.10gb, 1g.20gb, 2g.20gb,
  3g.40gb, 4g.40gb, 7g.80gb). A workload gets the smallest profile with at least ⌈share × 7⌉ compute slices and its
  memory within 95% of the profile's.
- **Placement.** An instance takes compute slices (7 per GPU) and a run of memory slices (8 per GPU) that must start at
  one of its profile's placements (1g: 0–6; 1g with two slices: 0, 2, 4, 6; 2g: 0, 2, 4; 3g: 0, 4; 4g and 7g: 0). A
  set of instances fits a GPU when an exact search finds non-overlapping placements within the compute budget: 3g +
  2g + 1g + 1g fits only with the 3g at slice 4.
- **Packing.** First-fit decreasing over GPUs, largest instances first. The result is compared with one whole GPU
  per replica (or ⌈share⌉ GPUs for a workload bigger than one).

## Output

Each workload's profile and the Kubernetes resource to request (`nvidia.com/mig-<profile>`, the GPU Operator's mixed
strategy), the GPUs needed with and without MIG and the saving per month, each GPU's layout, and with
`--mig-parted-out`, an NVIDIA mig-parted config with one named layout per distinct GPU layout. `devices: all` applies a
layout to every GPU of a node labeled `nvidia.com/mig.config=<name>`; to mix layouts within a node, edit `devices` to
GPU indices.

## Limits

A MIG instance has its share of memory bandwidth and L2 as well as compute, so a memory-bound model runs at about
its slice's share of the GPU's speed: check latency on the instance before moving production traffic. MIG instances
don't share idle capacity with each other the way time-slicing does; a workload whose peak is short and sharp may be
better on a time-sliced GPU. Profiles are as NVIDIA documents them for A100/H100 80 GB, H200 and B200; the `+me`
(media engine) profiles are not used.
