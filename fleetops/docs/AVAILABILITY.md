# Availability per gateway model

```bash
fleetops data import swissai trace.jsonl                          # or LiteLLM over remote write, GenTD26, any gateway records
fleetops availability --slo 99.5                                  # per model, the worst days
fleetops availability --slo 99.9 --by hour --from 2025-08-14 --to 2025-08-15 --json
fleetops availability --gateway litellm --min-requests 1000
```

It reads `gateway` records ([DATA-LAYER.md](DATA-LAYER.md#gateway)) and, per `gateway/model`, reports:

- **requests, failed, availability**: the share of requests that did not fail at the gateway. Counts are exact when the
  records carry `requests` and `failed` (SwissAI, GenTD26); otherwise they are estimated from `rate × windowS` and
  `failRate`, and the output says `exact: false`. A request with no end time is not a failure unless its source marked it
  failed. Availability says nothing about answer quality.
- **the SLO and its error budget**: `--slo` as a percentage (99.5) or a ratio (0.995); the budget is `(1 − SLO) ×
  requests` failures, `budgetSpent` the share of it used (above 1: breached).
- **periods** (`--by day`, the default; `hour`; or `none`): each one's availability, its share of the month's budget, and
  its burn rate (its failure rate over the rate the SLO allows). **worst**: up to five periods below the SLO, the ones
  with the most failures first.

Two kinds of model are listed apart rather than judged:

- **never served**: every request failed. On the SwissAI trace these are names like `Qwen/Qwen3-32Bb` (4,632 requests)
  and `claude-3-5-sonnet-20241022`, which the gateway never offered: a client or configuration problem, not an outage of
  something that worked. Averaging them in would understate the fleet by their volume.
- **low volume**: fewer than `--min-requests` (200) requests in the range; one failure would decide their SLO.

`fleet` sums the judged models; `fleet.withAll` adds the other two kinds back, so every request is counted once.
`rca detect` uses the same rules to choose which models it watches ([RCA.md](RCA.md)).

## On the SwissAI serving trace, one month

ETH's Swiss AI inference gateway, 31 July to 31 August 2025: 2,622,849 requests to 110 model names, 226,893 failed.
Against a 99.5% SLO:

| | |
|---|---|
| judged models | 25; 9 met, 16 breached; together 91.57% over 2,613,193 requests |
| never served | 27 model names, 6,503 requests |
| below 200 requests | 58 model names |
| Qwen/Qwen3-32B | 91.64% over 1,976,611 requests; worst day 2025-08-22 at 27.1% (49,462 of 67,871 failed) |
| meta-llama/Llama-3.3-70B-Instruct | 90.87%; 2025-08-15 at 73.8% (44,014 of 168,035) |
| Qwen/Qwen2.5-VL-72B-Instruct | 99.63%: met, with 74% of the budget spent |

The 2024 trace (636k requests, 26 models): 9 judged, 2 met, 84.2% together; 7 never-served names hold 18,858 requests.
Details and the incident detection results: [validation/public/swissai.md](../../validation/public/swissai.md).
