# `harness-ledger --engine` on a replica with more than 125,000 requests

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`harness-ledger report --engine FILE` (and `scan` and `economics` with `--engine`, which pass the same spans to
`ledger()`) charges self-hosted calls GPU time from the serving engine's request spans. `joinGpu` in
`harness-ledger/src/gpu.mjs` groups the requests by replica and takes each replica's window as
`Math.min(...rs.map(r => r.t))` to `Math.max(...rs.map(r => r.t + e2e))`. A spread passes every element as a separate
argument; on Node 22.24.0 a spread of 125,000 values passes and one of 130,000 throws `RangeError: Maximum call stack
size exceeded` (measured here with `Math.min(...new Array(n).fill(1))`). The 0.8.0 fix ("inputs past 125,000 items no
longer crash") changed harness-ledger's `import` and `mooncake --requests` paths but not this one.

125,000 requests is one replica's day at about 1.45 requests a second (125,000 / 86,400 s), so a day's vLLM OTLP trace
from a busy replica is enough. Reproduced on main: 200,000 `llm_request` spans on pod `vllm-0` (41 MB, one span per
line) with three harness calls whose spans are their parents → `harness-ledger report calls.jsonl --format otel
--engine engine.jsonl --replicas replicas.json --json` prints `harness-ledger: Maximum call stack size exceeded`, exit
1, and no report.

## Fix

Take the window in one loop over the replica's requests with `Math.min`/`Math.max` of two values. That is exactly what
the spread returned for a non-empty list (a replica in the map has at least one request), `NaN` included, so every
number in the report is unchanged: on the same input with 1,000 requests the `gpu` block of `--json` is identical
before and after.

## Tests

`harness-ledger/tests/gpu-join-large.test.mjs` (new): `joinGpu` with 150,000 overlapping requests on one replica gives
the window and busy time from the first start to the last end and the busy cost; `ledger()` with 150,000 engine spans
matches and prices the one harness call. Both fail on main with `RangeError` and pass with the fix. 150,000 is the
size `tests/large-inputs.test.mjs` uses.

## Not changed

- The time-based fallback match in `joinGpu` filters every request for each call without a parent-span link (calls ×
  requests). That is slow on large traces, not a crash; it is left for a separate change.
- Other spreads in harness-ledger: `importers.mjs` (one TraceLab call's timing events) and `profile.mjs` (a map of
  minutes) are bounded by small counts; `economics.mjs` has open pull requests and is left alone.

## Trade-offs

None in results. The loop is O(n), like the spread, and builds no argument list.
