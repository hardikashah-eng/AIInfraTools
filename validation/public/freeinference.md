# FreeInference agent trace: KV reuse and the agent profile, against the trace

[FreeInference](https://freeinference.org/) released 16 weeks (2026-05-17 to 2026-09-05) of coding and assistant
agents that ran through its gateway: 12,002 sessions, 1.19 million LLM requests, 1.21 million tool calls
([repository](https://github.com/HarvardMadSys/freeinference_agentic_trace),
[data](https://huggingface.co/datasets/harvardMadsys/freeinference_agentic_trace), CC BY 4.0; Nixon et al.,
*A Large-Scale Characterization of Human-Driven Agentic Workloads*, arXiv:2612.11778). Each request carries its
timing, model, anonymized provider, the provider's token counts and cache reads, and its prompt as chained 16-token
block ids (tiktoken o200k). The repository also publishes the release's own prefix-cache replay per week: a block read
hits when the block's previous read is still in flight or completed within the TTL.

FreeInference also published live GPU, SGLang and host telemetry through an API. That API now answers HTTP 410 Gone,
and the 30-day export needs a password, so only the agent trace is evaluated here.

## What was evaluated

Two complete weeks, 2026-05-31 (7,324 requests, 76 sessions of which 11 are subagents) and 2026-06-07 (6,859
requests, 80 sessions), read from the release's Parquet with `freeinference_week.py` (DuckDB) into the JSON lines the
tools read.

### Before

- `aiinfra inference kv-tiers` read only `hash_ids`: on FreeInference's `block_ids` it stopped with "no requests with
  block hashes". Renamed to `hash_ids`, the trace was read with the default 512-token block, 32 times the real one:
  every block 32 times too big, so a tier of a given size held 32 times too few. On the 2026-06-07 week at a 5-minute
  lifetime, glm-5.1 on 8 H200 then seemed to get 8.4% of its prompt from HBM; read at the right size, HBM serves 96.0%.
- kv-tiers had no notion of time: a cached block lived until LRU pushed it out. A provider's prompt cache (often 5
  minutes) and an engine's eviction timer expire blocks whatever the space, and agents pause for tools and people.
- `agentic stats` and `fit` didn't read the trace at all. Mapped by hand, a call whose provider reports no cache reads
  (all of providers G, J and K, and some of B's and C's: 10.4% of the calls in the 2026-06-07 week) counted as a full
  miss.

### After

**KV reuse by cache lifetime.** `kv-tiers --cache-block 256 --ttls …` against the release's replay (`ttl_only`, at
16-token blocks), every tier unlimited:

| TTL | 1 s | 10 s | 30 s | 1 min | 5 min | 10 min | 15 min | 30 min | 1 h | 3 h | 6 h | 1 day | none |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-06-07, the release | 47.55% | 80.77% | 89.98% | 92.37% | 96.15% | 96.86% | 97.11% | 97.46% | 97.71% | 97.90% | 97.95% | 98.05% | 98.07% |
| 2026-06-07, kv-tiers | 47.50% | 80.67% | 89.87% | 92.26% | 96.02% | 96.74% | 96.99% | 97.33% | 97.58% | 97.77% | 97.82% | 97.92% | 97.94% |
| 2026-05-31, the release | 23.88% | 82.52% | 90.19% | 92.40% | 95.91% | 96.77% | 97.28% | 97.64% | 97.85% | 98.02% | 98.07% | 98.14% | 98.15% |
| 2026-05-31, kv-tiers | 23.88% | 82.44% | 90.07% | 92.25% | 95.71% | 96.56% | 97.06% | 97.42% | 97.63% | 97.79% | 97.83% | 97.90% | 97.91% |

The largest gap is 0.13 points on the first week and 0.24 on the second. A reference replay at 16-token blocks, written
independently in DuckDB with the release's rule, reproduces the release's numbers to the last digit, and the same
replay at 256-token blocks is 0.1–0.25 points lower: the gap is the coarser block (a 256-token block whose last part
changed is a miss), not the model. kv-tiers sits a little above that reference because it weighs a request's last,
partial block by its tokens. At 16-token blocks the week is 42 million reads, past what the replay
holds in memory; kv-tiers says so and names the cache block to use.

**What the providers measured.** The providers that report cache reads (89.6% of the calls) read 97.4% of their prompt
tokens from cache in the 2026-06-07 week (B 97.5%, C 97.1%), about what a 5-minute lifetime gives in the replay
(96.0–96.2%). Prefixes reused across models are 0.3% of the reads; `--by-model` keeps models apart where that matters.

**HBM at the right block size.** glm-5.1 on 8 H200 (207 GB of HBM left for KV per replica), 5-minute lifetime: HBM
alone serves 96.0% of the prompt tokens, the whole of what that lifetime allows; 4 or 16 replicas with session
affinity serve 95.9%, so a DRAM or shared tier adds nothing at this week's concurrency (about one call in flight).

**The agent profile.** `agentic stats` and `fit` on the same weeks against the trace (DuckDB):

| | 2026-06-07 trace | agentic | 2026-05-31 trace | agentic |
|---|---|---|---|---|
| Calls | 6,859 | 6,859 | 7,324 | 7,324 |
| Sessions (top level) | 80 | 80 | 65 (+ 11 subagents) | 65 (subagents as their own streams) |
| Cache hit, providers that report it | 97.4% | 97.4% (92.7% counting the others as misses) | 95.6% | 95.6% (84.3% before) |
| Calls per session, median | 45.5 | 45 | 37 | 48 (top-level sessions only) |
| First prompt, median | 25.8k | 25.8k | 22.9k (all sessions) | 25.1k (top level) |
| Gap between calls in the tool loop, per-session mean, median | 3.13 s | 3.2 s | 2.99 s | 3.0 s |
| Mean prompt / p99 | 98.8k / 182k | 98.8k / 182k | 97.7k / 202k | 97.7k / 202k |

## What changed

- `kv-tiers` reads FreeInference requests (`block_ids`, `start_ms`/`end_ms`, `input_tokens`, `session`, `model`), takes
  the block size from the trace (16 for `block_ids`, a row's `block_tokens`) and warns when the block size doesn't fit
  the prompts, replays at `--cache-block`, models a cache lifetime with `--ttl` and `--ttls`, keeps models apart with
  `--by-model`, and refuses a replay too large to hold (`--max-reads`) with the cache block that fits.
- `agentic` reads FreeInference requests (subagents as their own streams of their top-level session), and its hit rate
  counts only calls whose provider reports cache reads (`cacheReported` is their share; the others are prefilled at the
  measured rate).
- `freeinference_week.py` turns a week of the release's Parquet into these JSON lines, and writes the trace's own
  numbers (`--reference`, with the release's replay from `--tallies`) for the check.
- The `freeinference` step in [validate.mjs](validate.mjs) downloads the week of 2026-06-07 (8 MB) and the release's
  replay, and checks both tools against them.

## Limits

- One release, mostly coding agents, at low concurrency (about one call in flight): it checks the reuse model and its
  time rule, not tier sizing under load, where LRU capacity matters more than lifetime.
- The release replays a TTL cache with no capacity limit; kv-tiers adds LRU capacity per tier, which the release
  doesn't model, so only the unlimited column is compared.
- Provider token counts and the trace's block tokens come from different tokenizers (provider G reports half the
  o200k count); kv-tiers counts blocks in the trace's tokens (`input_tokens`), the agent profile in the provider's.
- The step needs Python and DuckDB to read the Parquet; without them it is skipped and says so.
