# Chutes: replay, calibration and prefix-cache benefit on a year of production serving

[A Year in LLM Serving](https://github.com/HarvardMadSys/chutes_workload) (Harvard MadSys, CC BY 4.0) releases one
row per request for a year of [Chutes](https://chutes.ai/): 6,122,413,756 requests across 9,174 models. Each row has
the model (`chute_id`), the replica that served it (`instance_id`), the user, start and end time, prompt, output and
cached tokens, and TTFT for streamed calls. The trace is one 91 GB Parquet file, in time order.

This page is the evaluation behind the `chutes` step in [validate.mjs](validate.mjs), run on 2026-12-13.

## The data used

- **A window from the middle of the year.** 3,004,416 requests between 04:06 and 08:39 on day 176 (three row groups)
  were read straight from the S3 Parquet file, with DuckDB range requests. A 50,000-row random sample was kept, plus the
  first 50,000 requests of the two busiest models.
- **DeepSeek-R1 (`de510462-…`).** It is the busiest model in the window: 1,101,831 requests. Its first 50,000 requests
  cover 13 minutes, about 64 a second, on 34 replicas.
  - Mean prompt is 4,158 tokens, mean output 267 tokens.
  - 2% of its requests are streamed, so they record TTFT (p50 1.11 s, p99 4.37 s).
- **The paper's TTFT-by-cache table.** `data/paper/cache/ttft_by_input_cached.parquet` gives median TTFT by prompt size
  and cached share, measured across all models over the year.
- **Cached tokens are empty in this window.** `ct` is empty for all 3.0 million rows, so cache comparisons use the
  paper's table rather than the window.

## What the tools did before this change

- **`convert-trace` could not read the trace.** It failed with "Columns not found": it knew neither `started_at`, `it`,
  `ot` nor `ct`. It had no way to keep one model of a multi-model log, and it counted embeddings and model listings as
  "unreadable records".
- **`fleetscope run --trace` hid the comparison it already computed.** The engine compares recorded and simulated TTFT
  on the same requests, but the CLI dropped that comparison.
- **Calibration from a recorded trace existed only in the browser.**

## Replay against the recording

The graph is [chutes-r1.graph.json](chutes-r1.graph.json): DeepSeek-R1 class (MoE 671B, 37B active, MLA) on one pool of
34 instances of 8x H200, which is the instance count in the window. The trace's hardware isn't published.

The held-out window is minutes 6–12 (23,165 requests, 511 of them with a recorded TTFT):

| | TTFT p50 | TTFT p99 | TPOT p50 |
|---|---|---|---|
| Recorded | 1.10 s | 4.30 s | 49 ms |
| Spec sheet, as drawn (H200) | 0.10 s (−91%) | 0.69 s (−84%) | 7 ms (−85%) |
| Spec sheet on B200 | 0.07 s (−94%) | 0.38 s (−91%) | 5 ms (−89%) |
| Calibrated on minutes 0–6 | 1.02 s (−7%) | 3.17 s (−26%) | 49 ms (−1%) |

- **Uncalibrated, the roofline is far too fast.** It is about 10x too fast on TTFT and 7x on TPOT for this production
  traffic. No GPU choice closes the gap.
- **Without a fixed overhead, calibration still fails on TTFT.** Fitting only the prefill and decode multipliers got
  TPOT right (−6%) but left TTFT p50 at −43%, with the prefill multiplier at its limit.
- **The reason is a floor in recorded TTFT.** Recorded TTFT is about 0.72 s plus 0.084 s per 1,000 uncached prompt
  tokens. The paper's year-wide table gives about 1.1 s plus 0.10 s per 1,000. The 0.7–1.1 s floor is the same for a
  1k-token prompt and a 64k-token one. That is gateway, network and TEE time (these are `-TEE` deployments), which no
  prefill speed produces.
- **With the overhead, both fit.** Calibration now fits that floor as a fixed first-token overhead (0.69 s) and the
  prefill multiplier fits the slope. The held-out minutes then match within 7% at TTFT p50 and 1% at TPOT p50.

## Prefix-cache benefit

This is TTFT uncached divided by TTFT with 90% of the prompt cached. The simulated runs are at light load on the R1
graph; the measured column is the paper's table:

| Prompt | Measured (paper) | Spec sheet | Calibrated |
|---|---|---|---|
| 2k tokens | 2.5x | 4.4x | 1.1x |
| 8k | 1.7x | 8.3x | 1.4x |
| 16k | 2.2x | 9.7x | 1.8x |
| 32k | 4.3x | 9.7x | 2.4x |
| 64k | 5.8x | 9.6x | 3.4x |
| 100k | 4.8x | 10.0x | 4.3x |

- **Uncalibrated, it overstates the cache's benefit.** It assumes TTFT is all prefill, so caching 90% of the prompt
  makes it about 10x faster. The mean error is 2.6x in either direction (geometric).
- **Calibrated, the error halves.** The fixed overhead caps the benefit; the mean error falls to 1.5x.
- **The calibrated model now understates small prompts.** The table spans every model and the whole year, while the
  calibration is one model's 6 minutes.

## Load balance

- **DeepSeek-R1 is spread evenly.** Over its 34 replicas, the busiest replica got 1.12x the mean requests and 1.09x the
  mean prompt tokens (coefficient of variation 0.06).
- **The window's 50,000-row sample spans 746 replicas.** The busiest handles 8.4x the mean requests. That reflects
  models of very different popularity, not imbalance inside one model.
- **`convert-trace` now reports this per replica.** Use it with `--where` to check one model.

## What changed

- **`convert-trace` and FleetScope's trace import:**
  - They read Chutes' columns, and take e2e from start and end times when there is no e2e column.
  - `--where COLUMN=VALUE` keeps rows by column.
  - Calls without tokens are skipped and counted by function name.
  - Per-replica balance is reported.
- **`fleetscope run --trace`** prints the recorded-vs-simulated TTFT and TPOT (`fleet[0].recorded` in `--json`).
- **`fleetscope calibrate SOURCE --trace FILE [--pool ID] [-o FILE]`** fits a pool to the recorded latency from the
  command line.
- **Calibration also fits a fixed first-token overhead** (`calibOverheadS` on a pool, also in its form). It delays the
  first token and the end of a request, not TPOT, and uses no GPU.
- **[chutes_window.py](chutes_window.py)** cuts one model's window out of the Parquet file with DuckDB range requests.

## Limits

- **The hardware is a guess.** Chutes doesn't publish what ran DeepSeek-R1, so the graph assumes 8x H200 per replica.
  Calibration absorbs the difference, which is also why the decode multiplier reaches its limit (5x).
- **TTFT comes from 2% of requests.** Only R1's streamed requests record it: about 500 per 6 minutes.
- **The cache comparison is approximate.** It sets one model's calibration against a table for every model and the
  whole year. In the window, `ct` is empty, so per-request cache hits can't be checked here.
- **TTFT p99 is still 26% low after calibration.** The recorded tail has causes the model doesn't (retries, network,
  noisy neighbors).
