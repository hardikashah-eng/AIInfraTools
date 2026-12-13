# Public data validation

Unit tests use fixtures. This runs every tool the way a user would, end to end on public traces and logs, and checks each outcome against what the data is known to contain. It runs weekly in CI ([`public-data.yml`](../../.github/workflows/public-data.yml)) and on demand:

```bash
node validation/public/validate.mjs                        # downloads once into ./public-data; report in ./validation-out
node validation/public/validate.mjs --only azure,mooncake  # some steps
node validation/public/validate.mjs --full                 # also the full Philly archive (~1 GB)
```

A dataset that can't be downloaded is skipped and says why. Any failed check exits 1. The report (`report.md`, `report.json`) lists every command, so each step can be repeated by hand.

| Step | Data | What it runs | What must hold |
|---|---|---|---|
| demo | Philly, one real week (ships with the repo) | `aiinfra demo`: observe → diagnose → simulate → plan | ~315,000 GPU-hours; ≥ 5 failure incidents with a workload cause; a plan worth > 1,000 GPU-hours a week |
| freeinference | FreeInference agent trace, the week of 2026-06-07, and the release's own cache replay ([write-up](freeinference.md)) | `freeinference_week.py` (DuckDB), `inference kv-tiers --ttls`, `agentic stats` | 6,859 requests in 80 sessions; the hit rate within half a point of the release's replay at every TTL from 1 s to none; the agent profile's cache hit within half a point of the providers' reported cache reads |
| azure | Azure LLM inference traces 2023 (code, conversation) | `fleetops data import azure-llm`, `convert-trace`, `fleetscope run --trace` | > 20,000 requests; a 10-minute window of > 2,000 replays with finite TTFT and TPOT p99 |
| maas | Alibaba MaaS 2026, one `instance_daily` shard pulled from the 10.5 GB archive with range requests, days 140–146 ([what it found](maas.md)) | `maas_extract.py` (DuckDB), `gpu-ledger import maas`, `report`, `insights` | > 10,000 instance segments; GPU-hours within 0.1% of the trace's sum, overall and per workload; idle share within 0.5 points of the duty cycle's; the idle serving replicas found within 2% of the online idle the trace shows |
| burstgpt | BurstGPT (Azure OpenAI ChatGPT and GPT-4 requests) | `convert-trace` on a busy half hour, `fleetscope run --trace` | > 1,000 requests; a finite TTFT p99 |
| chutes | Chutes, a year of production LLM serving (DeepSeek-R1's 12 minutes; the paper's TTFT-by-cache table). Needs `pip install duckdb`. [Evaluation](chutes.md) | `chutes_window.py`, `convert-trace --where`, `fleetscope calibrate` on 6 minutes, `fleetscope run --trace` on the next 6 | > 15,000 requests in 6 minutes on 20–60 instances; a fixed first-token overhead found; the calibrated pool within 20% of the held-out TTFT and TPOT p50; the cache benefit at 64k tokens within 2x of the paper's |
| mooncake | Mooncake (Kimi) conversation and tool-agent traces | `agentic stats`, `inference kv-tiers` | > 20,000 tool-agent requests; prefix hit rate 30–95%; > 10,000 conversation requests sized |
| rcaeval | RCAEval RE2-OB: 90 faults (cpu, mem, disk, delay, loss, socket) injected into Online Boutique services, metrics from Hugging Face ([what it found](rcaeval.md)) | `data import rcaeval`, `rca eval` (component labels), `rca localize` per case and on its normal period alone | the root-cause service first in ≥ 80% of cases and in the top 3 in ≥ 92%; the fault's change point found in ≥ 85%; a change "found" in ≤ 10% of normal periods |
| acme | AcmeTrace Kalos (3 months, 1,416 A100s) | `fleetops data import acme`, `rca detect --diagnose` | > 50,000 jobs; failure incidents found; no node named from a node count |
| openrca | OpenRCA Bank (21 days, 136 labeled failures; the telemetry is a local copy, the published RCA-agent's answers come from GitHub) | `fleetops data import openrca --labels-out --baseline`, `rca eval` | 136 tasks; the archived agent scores about 0.22; fleetops scores above it and finds the component in at least 35% of points ([results](openrca.md)) |
| mlperf | MLPerf Inference v5.0, Llama 2 70B Server (H100, H200, B200, MI325X) | `fleetops data import mlperf`, `calibrate benchmarks` | the calibrated sizer matches the 8 GPUs MLPerf used on H100 |
| gentd26 | Alibaba GenTD26: a Stable Diffusion serving system's gateway, model loads and pod GPUs (about 23 hours), and its app trace (3 weeks) | `fleetops data import gentd26`, `rca detect --diagnose` | about 143 pods with GPU samples over about 23 hours; the app trace's failure rate about 1.5%; failure bursts found as `errors` incidents; no incident on the steady serving system; none blamed on a change |
| swissai | SwissAI serving trace 2025 (ETH EASL), the first 300 MB of `trace.jsonl` by range request ([what it found](swissai.md)) | `fleetops data import swissai`, `availability --slo 99.5`, `rca detect` | over 300,000 requests; failure share 1–40%; every request counted once and availability exactly 1 − the failure share; 1–150 error incidents, none open over a day, none on a never-served model |
| logs | real-format kernel log, `kubectl` events, NVSentinel, `nvidia-smi -q` (ship with the repo) | `fleetops logs --files` | the kernel's XID 48 resolved from its PCI address to GPU 1 and its UUID; ≥ 3 sources in one view |
| philly-full | Philly, the original archive (`--full`) | `fleetops data import philly-machines`, `philly-jobs` | > 10,000 placements in the week |

## What it found the first time

Running it on 2026-12-09 found five problems that the fixtures had hidden. All are fixed in the same change:

| Problem | Seen on | Fix |
|---|---|---|
| Root-cause analysis blamed "a device or node fault on **1**": AcmeTrace's `node_num` (a count) was stored as the job's node list | AcmeTrace | the count is `nodeCount`; root-cause analysis reads node names only |
| BurstGPT, one of the most-used public serving traces, could not be read (`Timestamp, Request tokens, Response tokens`), and the error was a stack trace | BurstGPT | the columns are recognized; `convert-trace` prints one line and exits 1 |
| `goodput` and `tune` on a historical store reported an empty week: the default window ended at the wall clock | AcmeTrace | the default window ends at the store's newest record when that is over a day old |
| `goodput` on job outcomes alone printed an empty table ("the biggest losses: .") | AcmeTrace | it says what is missing (placements) and how to get it |
| `aiinfra demo --help` ran the demo and wrote `aiinfra-demo/` into the current folder | — | `--help` prints usage |

The results of that run:

| Step | Result | Numbers |
|---|---|---|
| demo | pass | 315,422 GPU-hours, goodput 0.799, 9 incidents, a plan worth 6,914 GPU-hours a week |
| azure | pass | 28,185 requests imported; 2,867 replayed; SLO 1.0; TTFT p99 0.431 s, TPOT p99 0.027 s |
| burstgpt | pass | 5,911 requests in the half hour; SLO 0.9998; TTFT p99 0.339 s; 8 GPUs at peak |
| mooncake | pass | 23,608 tool-agent requests, prefix hit rate 0.571, input p50 6,346 tokens; 12,031 conversation requests sized for KV tiers |
| acme | pass | 62,410 jobs, 55 incidents, none blaming a node count |
| openrca | pass (on the per-minute rollups, 2026-12-13) | mean task score 0.367 vs the published RCA-agent's 0.222; component 47% vs 27%, time 34% vs 19% ([openrca.md](openrca.md)) |
| mlperf | pass | H100: 16 GPUs from spec sheets, 8 calibrated (MLPerf used 8) |
| logs | pass (with `fleetops logs`) | XID 48 → GPU 1 and its UUID; kernel, Kubernetes and NVSentinel in one view |

## GenTD26 (added 2026-12-13)

[GenTD26](https://github.com/alibaba/clusterdata/tree/master/cluster-trace-v2026-GenAI) is a Stable Diffusion serving system measured at three layers: the gateway (QPS, queue size and wait), the pipeline (base-model, LoRA and ControlNet loads, pure inference, end-to-end latency) and the pods (GPU duty cycle, GPU and host memory). About 23 hours across 143 pods, one sample a minute; plus an application trace of 26,823 requests over three weeks (a different, earlier period) with each request's status.

**Before:** fleetops had no way in, and `rca detect` watched only vLLM TTFT/TPOT and job failures. A gateway model's error rate, or end-to-end latency of non-streaming or non-LLM work, was never an incident.

**The data itself.** In the minutes where a pod's end-to-end latency is above twice its own median, the run itself is what grew: pure inference time correlates 0.86 with end-to-end latency, and GPU duty is 53% against 20% in normal minutes, while model and LoRA reload time and gateway queue time are the same as in normal minutes. Across all pods, median end-to-end latency stays between 14.6 and 18.5 s every hour of the 23 (except a few evening hours with under 100 requests).

**After** (`fleetops data import gentd26`, `rca detect --diagnose`):

| | |
|---|---|
| imported | 153,350 pod GPU samples (144 pods), 5,897 gateway windows |
| serving system (`gentd26/sd-pipeline`) | no incident: its latency holds steady over the 23 hours |
| app trace (`gentd26-app`) | 21 incidents in three weeks: 15 failure bursts (5 to 32 failures each, at 4 to 27× the day's failure rate) and 6 latency regressions |
| causes | 8 put down to traffic above the same hours of the day before; 13 with no supported cause, said so. None blamed on a change: the thousands of routine model and LoRA loads are not stored as changes |

Two fixes came out of it: `rca detect` now watches gateway models (latency and errors, [RCA.md](../../fleetops/docs/RCA.md)), and the `load` rule compares a gateway model's traffic with the same hours the day before. Against the whole previous day, every evening peak read as "2× its baseline" (14 of 21 incidents). The new `gateway-stage` rule names the part of the request that grew (queue, model loading or the run itself); the app trace has no stage timings, so it does not fire there.

Since the SwissAI evaluation ([swissai.md](swissai.md)) incidents end at their last bad window and split across quiet gaps: the app trace's 114-hour incident over 5 failures now ends after 4 hours, and it has 32 shorter incidents (19 errors, 13 latency) instead of 21.

Limits: `model_predict_data_anon.csv` covers a subset of requests (its median is above the end-to-end median), so `predictP50` is a signal of change, not a share of latency. The app trace and the container metrics are different periods and can't be joined.

## Not reachable from every network

Some public GPU-failure data is hosted outside GitHub and is not downloaded here: OLCF Summit's GPU double-bit-error snapshots (doi.ccs.ornl.gov), and data on Hugging Face. The NCSA Delta GPU resilience study (SC '25) describes its logs but doesn't publish them. Where they are reachable, they can be added as steps the same way.
