# Offline AIPerf receipt and retry exercise

Run with a payload-free [per-request AIPerf metrics export](https://docs.nvidia.com/aiperf/tutorials/metrics-analysis/working-with-profile-export-files) and a separate offered-arrival ledger captured from your replay plan **before** dispatch:

```sh
aiinfra hybrid aiperf-receipt --arrivals arrivals.json --input profile_export.jsonl --slo-ms 500 --json
```

The ledger is a local, normalized input (not an AIPerf export format):

```json
{"schemaVersion":1,"arrivals":[{"session_num":0,"turn_index":0,"scheduledMs":0},{"session_num":1,"turn_index":0,"scheduledMs":25}]}
```

Use the profiler's known session/turn mapping, including turns missing from the export. Do not infer the ledger from exported rows or use transient request UUIDs as scheduled IDs. Inputs should be for **one** run and the same plan. The receipt ignores warmup and counts duplicate profiling records at a scheduled key as ambiguous rather than picking one. Errors, canceled requests, over-target requests, unknown timing, unmatched rows, and absent scheduled turns remain separate. Two SHA-256 digests pin the exact file bytes, not authenticity or time-of-capture. No prompts, output text, request IDs, upstream error text, or file paths are written in a successful receipt. This is a local CLI workflow, not an MCP tool.

TTFT starts at dispatch, not the scheduled arrival. This is not an arrival-to-first-token SLO, a timing-lag diagnosis, or live validation. For 100 scheduled turns with 80 qualifying, 10 errors, and 10 absent, confirmed attainment is 80%, not 89%. The receipt never recommends a placement by itself: compare matched workloads under equivalent schedule adherence, verify eligibility, and include retries and egress in cost.

## Synthetic retry amplification

```sh
aiinfra hybrid retry-amplification --json
```

The [Azure OpenAI public postmortem](https://azure.status.microsoft.com/en-us/status/history/?trackingId=LYXT-C1Z) motivates checking retries separately from user outcomes. This offline exercise is invented, not a replay of Azure telemetry. Two failed attempts and one successful fallback produce one logical outcome, three attempts, and an SLO miss. Failed-attempt time is observed in the fixture; the cause and any WAN contribution remain unknown. No network calls or changes to routing are made.
