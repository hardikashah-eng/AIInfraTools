# Offline AIPerf receipt and retry exercise

Use a payload-free [per-request AIPerf metrics export](https://docs.nvidia.com/aiperf/tutorials/metrics-analysis/working-with-profile-export-files), a ledger recorded **before** dispatch, and a manifest recorded by the same capture process:

```sh
aiinfra hybrid aiperf-receipt --arrivals arrivals.json --input profile_export.jsonl --run-manifest receipt-run.json --slo-ms 500 --json
```

### Capture contract

1. Before dispatch, the runner generates a fresh opaque run ID (for example, a random UUID), writes the version 2 ledger, and retains the SHA-256 of those exact bytes. Use a fresh output directory for each run and a known mapping of profiler session/turn ordinals, including turns that never export:

   ```json
   {"schemaVersion":2,"runId":"618ad5b0-5f51-4b04-94a8-968a67ce30ad","phase":"profiling","arrivals":[{"session_num":0,"turn_index":0,"scheduledMs":0},{"session_num":1,"turn_index":0,"scheduledMs":25}]}
   ```

2. On completion, the same runner writes a JSON manifest from the pre-dispatch digest and the exact detailed export it just captured. Fields: `schemaVersion: 1`, `runId` (same as the ledger), `phase: "profiling"`, `arrivalsSha256` (the retained digest), and `profileSha256` (the detailed JSONL digest). Digests use lowercase hexadecimal. A benchmark ID copied from an aggregate summary does not bind the detailed export. Do not reconstruct a capture manifest by picking files manually.
3. The receipt checks run and phase, then both file digests before classifying any outcomes. It rejects a different run's export or manifest even when all session/turn ordinals are identical. Capture binding relies on a trusted runner; it is not a signature or independent proof of creation time. This CLI verifies the manifest but does not create it or launch the benchmark.

Existing version 1 ledgers (just `schemaVersion: 1` and `arrivals`) and manual pairs without a capture manifest remain readable for diagnostics. Their coverage and provenance are **unverified**, confirmed attainment is null, and placement is withheld. The receipt excludes warmup and counts duplicate profiling records as ambiguous. It keeps errors, cancellations, over-target requests, unknown timing, unmatched rows, and absent turns separate. It does not emit prompts, output text, request IDs, upstream error text, or file paths. This is a local CLI workflow, not an MCP tool.

TTFT starts at dispatch, not the scheduled arrival. This is not an arrival-to-first-token SLO, a timing-lag diagnosis, or live validation. For 100 scheduled turns with 80 qualifying, 10 errors, and 10 absent, confirmed attainment is 80%, not 89%. The receipt never recommends a placement by itself: compare matched workloads under equivalent schedule adherence, verify eligibility, and include retries and egress in cost.

## Synthetic retry amplification

```sh
aiinfra hybrid retry-amplification --json
```

The [Azure OpenAI public postmortem](https://azure.status.microsoft.com/en-us/status/history/?trackingId=LYXT-C1Z) motivates checking retries separately from user outcomes. This offline exercise is invented, not a replay of Azure telemetry. Two failed attempts and one successful fallback produce one logical outcome, three attempts, and an SLO miss. Failed-attempt time is observed in the fixture; the cause and any WAN contribution remain unknown. No network calls or changes to routing are made.
