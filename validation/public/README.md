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
| azure | Azure LLM inference traces 2023 (code, conversation) | `fleetops data import azure-llm`, `convert-trace`, `fleetscope run --trace` | > 20,000 requests; a 10-minute window of > 2,000 replays with finite TTFT and TPOT p99 |
| burstgpt | BurstGPT (Azure OpenAI ChatGPT and GPT-4 requests) | `convert-trace` on a busy half hour, `fleetscope run --trace` | > 1,000 requests; a finite TTFT p99 |
| mooncake | Mooncake (Kimi) conversation and tool-agent traces | `agentic stats`, `inference kv-tiers` | > 20,000 tool-agent requests; prefix hit rate 30–95%; > 10,000 conversation requests sized |
| acme | AcmeTrace Kalos (3 months, 1,416 A100s) | `fleetops data import acme`, `rca detect --diagnose` | > 50,000 jobs; failure incidents found; no node named from a node count |
| openrca | OpenRCA Bank (21 days, 136 labeled failures; the telemetry is a local copy, the published RCA-agent's answers come from GitHub) | `fleetops data import openrca --labels-out --baseline`, `rca eval` | 136 tasks; the archived agent scores about 0.22; fleetops scores above it and finds the component in at least 35% of points ([results](openrca.md)) |
| mlperf | MLPerf Inference v5.0, Llama 2 70B Server (H100, H200, B200, MI325X) | `fleetops data import mlperf`, `calibrate benchmarks` | the calibrated sizer matches the 8 GPUs MLPerf used on H100 |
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

## Not reachable from every network

Some public GPU-failure data is hosted outside GitHub and is not downloaded here: OLCF Summit's GPU double-bit-error snapshots (doi.ccs.ornl.gov), and data on Hugging Face. The NCSA Delta GPU resilience study (SC '25) describes its logs but doesn't publish them. Where they are reachable, they can be added as steps the same way.
