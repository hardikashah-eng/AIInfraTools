# SwissAI serving trace: availability and incident detection

[SwissAI serving trace](https://huggingface.co/datasets/eth-easl/swissai-serving-trace) (ETH EASL): requests to the Swiss AI
inference gateway, each with its model, status (`DEFAULT` or `ERROR`), creation and finish times and reported token
counts. The 2025 `trace.jsonl` has 16.3 million requests; the 2024 `data.jsonl` 636,000. The card tags the license
"other", so the repository's fixtures are synthetic.

**What was evaluated.** One month of the 2025 trace (2025-07-31 22:00 to 2025-08-31 22:00 UTC: 2,622,849 requests,
110 model names, 226,893 failed, the first 1 GB of `trace.jsonl` read on the user's machine) and the whole 2024 trace.
CI checks a 300 MB prefix of `trace.jsonl` each week (`swissai` step, below); the month's numbers here come from that
local run.

**Before:** fleetops could not read the trace. Its gateway incident detection (added for GenTD26) had never seen
traffic like this: bursty (evaluation jobs send tens of thousands of requests in minutes, then nothing for hours), with
retry storms during outages, 110 model names of which 27 never served a request, and failures that are either instant
rejections (median 0.07 s) or 30-minute timeouts.

## Availability (`fleetops availability --slo 99.5`)

| month of 2025 | |
|---|---|
| judged (≥ 200 requests, at least one success) | 25 models, 2,613,193 requests: 91.57%; 9 met 99.5%, 16 breached |
| Qwen/Qwen3-32B (75% of traffic) | 91.64%; worst day 2025-08-22 at 27.1% (49,462 of 67,871 failed), then 08-09 at 78.4% |
| meta-llama/Llama-3.3-70B-Instruct | 90.87%; 2025-08-15 at 73.8% (44,014 of 168,035) |
| Qwen/Qwen2.5-VL-72B-Instruct | 99.63%, met, 74% of the budget spent |
| never served | 27 names, 6,503 requests (`Qwen/Qwen3-32Bb` 4,632; `claude-3-5-sonnet-20241022` 715) |
| fewer than 200 requests | 58 names |

Every request is counted once (`fleet.withAll` = 2,622,849 requests, 226,893 failed), and each model's availability is
exactly 1 − its failed share (checked against DuckDB on the raw rows). 2024: 9 judged models at 84.2% together, 2 met;
7 never-served names hold 18,858 requests; `swissai/ethel-70b-magpie` ran at 21%.

## Incident detection (`rca detect`)

**Reference.** Computed from the raw rows with DuckDB, independently of fleetops: 5-minute windows of a model with at
least 20 requests, 10 failures and a failure rate of at least 20% (and 5× the model's median window rate), merged when
consecutive; models with fewer than 200 requests or none that succeeded are left out. 93 reference outages on 11
models in the 2025 month; 49 on 4 models in 2024.

| 2025 month | before | after |
|---|---|---|
| incidents (errors + latency) | 85 (66 + 19) | 116 (77 + 39) |
| error incidents' recall (reference outages inside one) | 0.88 | 0.98 |
| precision (error incidents that contain a reference outage) | 0.70 | 0.74 |
| reference failures inside an incident | 97.7% | 99.9% |
| alarm after the reference onset, median / p90 | 0 / 5 min | 0 / 5 min |
| longest error incident | 121.5 h | 12.4 h |
| longest latency incident | 201.4 h | 9.3 h |

| 2024 trace | before | after |
|---|---|---|
| recall | 0.76 | 0.88 |
| precision | 0.63 | 0.70 |
| reference failures inside an incident | 42.5% | 90.7% |
| longest latency incident | 895 h | 5.8 h |

Of the 19 error incidents in the 2025 month that contain no reference outage, 8 are failures spread over windows of
fewer than 20 requests (often 100% failing: real, but below the reference's volume rule) and most of the rest are
surges of 6–19% failures, below its 20% bar; none is on a never-served or low-volume model.

**What changed** ([RCA.md](../../fleetops/docs/RCA.md)):
- the error baseline is the median window failure rate over the previous 7 days, every window counted once. The pooled
  trailing-day rate it replaces let a long outage (with its retry storm) become the baseline and end its own incident
  early: that is the 2024 recall and the 42% of failures covered;
- an incident needs the rate up by 5 points, 5 failures and 20 requests: a 0.1% → 0.3% blip on a busy model was an
  incident before;
- incidents end at their last bad window and split where bad windows are more than an hour (and four windows) apart;
  latency the same way. Sparse traffic held incidents open for days: 121 h, 201 h, 895 h;
- models with fewer than 200 requests in the range, or none that ever succeeded, are not watched.

On GenTD26 the same changes end its 114-hour incident over 5 failures after 4 hours and split its 98-hour latency
incident into spells; its app trace now has 32 incidents (19 errors, 13 latency) instead of 21, each shorter.

## The CI step

`swissai` range-downloads the first 300 MB of `trace.jsonl` (whole lines), imports it, and checks: over 300,000
requests, several models, a failure share between 1% and 40%, every line read, availability from exact counts with every
request counted once and equal to 1 − the failure share, judged models with volume and a success, between 1 and 150
error incidents, none open longer than a day, and none on a never-served model. Its first run in CI (2026-12-13, the
published file): 767,337 requests to 96 model names, 16.9% failed; 22 judged models (16 breach 99.5%), 19 never served;
Qwen3-32B at 83.66%; 52 error and 32 latency incidents, the longest 12.4 h.

## Limits

- The reference is a threshold rule, not ground truth: no outage labels are published. Its 20% bar and 20-request
  windows decide what counts as an outage; at a 50% bar recall stays 0.98 and precision falls to 0.61.
- Availability is the gateway's view: a request that succeeded with a bad answer counts as available, and failures the
  client caused (an invalid request) count as failures unless the model never served anything.
- The trace is bursty batch work more than steady user traffic, so time-of-day baselines mean little here; the detector
  falls back to trailing windows.
- Only a prefix of the 2025 trace is checked in CI; the month above is one run on a local copy. The published file's
  first 300 MB is not the same month (it fails more: 16.9% against 8.7%), so the two sets of numbers differ.
