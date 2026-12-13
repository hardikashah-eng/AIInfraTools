# Alibaba MaaS 2026: what gpu-ledger got right, and what it missed

[cluster-trace-v2026-maas](https://github.com/alibaba/clusterdata/tree/master/cluster-trace-v2026-maas) (ACM ATC '26)
is six months of production LLM inference at Alibaba: 145 million daily instance segments with the GPUs each
instance held, how often its GPUs did anything (20-second duty-cycle samples), SM and memory utilization, online or
offline, and prefill, decode or fused. Its use here is capacity and utilization: does the ledger account for the
GPU-hours the way the trace does, and does it find the waste the trace shows?

The evaluation ran `gpu-ledger import maas`, `report` and `insights` on a 50,000-row random sample of
`instance_daily` (from two of its 61 shards), and compared every number with the same aggregate computed with DuckDB
on the same rows.

## The numbers

| | The trace (DuckDB) | gpu-ledger |
|---|---:|---:|
| Allocated GPU-hours | 129,368.8 | 129,369 |
| Idle share (1 − duty-cycle busy) | 18.94% | 19% (0.1894) |
| Idle, online / offline | 22.8% / 16.3% | 23% / 16% |
| Idle, prefill / decode / fused (online) | 10.9% / 4.0% / 24.1% | 11% / 4% / 24% |
| SM while busy, online / offline | 21.1% / 50.3% | 21% / 50% |
| GPU-hours with SM measured at all | 74.3% | 74% (now reported) |
| Idle GPU-hours in online replicas busy < 20% (≥ 2 GPU-h each) | 8,163 | before: none flagged; after: 8,164 (`idle-replicas`, no size threshold) |
| Idle GPU-hours in offline allocations busy < 20% | 7,080 | 5,117 (`held-idle`; the rest is in segments under 2 GPU-hours) |

## What the trace exposed, and the fixes

1. **Idle serving replicas were invisible.** The `held-idle` insight skipped everything whose use case is inference,
   and the serving insights need token counters, which this trace (like many fleets without vLLM metrics) doesn't
   have. So 8,163 idle GPU-hours in online replicas that were busy less than a fifth of the time produced no finding
   at all. A new insight, `idle-replicas`, finds them from utilization alone, per deployment, with the number of
   replicas and the idle GPU-hours (8,164 with no size threshold, where the trace sums 8,163; at the default 20
   GPU-hours a month, the 8 largest on this sample).
2. **Anonymized GPU types could become real GPUs.** `gpuKey` matched spec-sheet names anywhere in a string, so
   `gpu_2c76bc8a0add…` (a SHA-256 that contains `a10`) became an A10, with its 24 GB and 125 TFLOPS. Anonymized types
   are now kept as they are, and a known name matches only as a whole token. Real names (`NVIDIA-A10G`,
   `NVIDIA-H100-80GB-HBM3`, `AMD Instinct MI300X`) map as before.
3. **Busy is a duty cycle here, and the report didn't say so.** A GPU counts as busy in a sample when any kernel runs,
   so 81% busy sits next to 21% SM activity while busy in online serving. Idle is a lower bound, and "useful" an upper
   bound. The report now says for what share of GPU-hours busy came from GPU utilization or a duty cycle, and for what
   share SM was measured (74% here: a quarter of the fleet's GPU-hours, including whole GPU types, have no SM data).
4. **Unpriced savings were in no order.** The trace has no prices (its GPU types are anonymized), and insights were
   sorted by dollars only. They now rank by GPU-hours after the priced ones.
5. **Prefill and decode couldn't be reported separately.** Reports group by labels now: `--by label:workload,label:pdRole`.

The importer keeps the trace's own semantics: fractional GPU equivalents, GPU-hours exactly (a segment's place within
its day isn't released, so it starts at the day's start), `gpu_mem_util` as a mean (`memMean`, never used as a peak to
size work onto a smaller GPU), `\N` as unknown rather than zero, and `base_id = '-'` as no base model.

## Limits

- The 50,000-row sample is 0.03% of the trace. Monthly savings at the default thresholds are small for that reason;
  the shares and the match to the trace are what carry over.
- `app_metrics.csv` (hourly TTFT, TPOT, KV-cache use and normalized QPS per application) is not read yet. It is the
  input for checking serving capacity against the Inference Sizer, a follow-up.
- `instance_week_5min` (five-minute series for a week) isn't used: the daily table carries the same allocation and
  utilization, and the ledger has no sub-day placement to gain from it.

## Running it

```bash
duckdb -c "COPY (SELECT * FROM 'instance_daily/*.parquet' WHERE day BETWEEN 140 AND 146) TO 'daily.csv' (HEADER, NULLSTR '\N')"
gpu-ledger import maas daily.csv --origin 2026-01-01 --out usage.jsonl
gpu-ledger report --usage usage.jsonl --by label:workload,label:pdRole
gpu-ledger insights --usage usage.jsonl
```

The public-data validation (`node validation/public/validate.mjs --only maas`) does the same on one shard it pulls
out of the archive with HTTP range requests (`maas_extract.py`), and checks the ledger against the trace's own sums.
