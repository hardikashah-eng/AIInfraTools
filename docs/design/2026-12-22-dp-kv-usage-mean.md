# KV cache in use on data-parallel vLLM servers

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

A serving record's `kvUsage` is the share of the KV cache in use, 0 to 1 (`fleetops/src/schema.mjs`; the query catalog
reads it as a ratio). fleetops reads it from vLLM's gauge `vllm:gpu_cache_usage_perc` (v0), renamed
`vllm:kv_cache_usage_perc` in v1. From memory of vLLM's metrics code (not re-checked against a release for this
change): the gauge is set per engine, as the fraction of that engine's KV blocks in use, and a data-parallel server
(`--data-parallel-size N`) exposes one series per engine on its single `/metrics`, told apart by an `engine` label.

Two paths added those series:

- the remote-write stream (`fleetops/src/stream-serving.mjs`): one stream per scrape target, pool and model, so all
  engines of one server land in one snapshot. The idle-window fallback summed the gauge itself, and the busy path took
  `kvUsage` from FleetScope's `fromVllmMetrics`, which also sums;
- `fleetops data import vllm` (`fleetops/src/adapters/live.mjs: vllmSnapshot`), through the same `fromVllmMetrics`.

Reproduction on main: two engines at 0.7 and 0.6 on one target; the streamed record reads `kvUsage: 1.3` (130%), idle
or busy, and so does an imported `/metrics` file. `fleetops tune` (`kvUsage >= 0.9` as "KV-bound"), `rca` and
`evidence` ("pool at 130% KV cache") then read a share that cannot exist.

## Fix

`kvUsageOf(parsed, model)` in `fleetops/src/adapters/live.mjs`: the mean of the gauge's series on one scrape (v0 name
first, then v1, as before), optionally kept to one `model_name` as `fromVllmMetrics` does. Both `vllmSnapshot` and both
branches of the stream use it, so streamed and imported records still match. Requests running and queued still add
up across engines, which is right for counts.

## Mean, not max

- Each data-parallel engine runs the same model with the same config on the same GPU type, so its KV block pool is the
  same size; the mean of per-engine fractions is then blocks in use over blocks in total for the server (assumed, not
  measured: unequal pools would need a block-weighted mean, and vLLM exposes the block count only in its
  `vllm:cache_config_info` labels).
- `fleetops pull` already reads the gauge as `avg by (model_name, pool, …)` (`fleetops/src/pull.mjs`,
  `SERVING_QUERIES.kvUsage`), so the three ingest paths now agree.
- Max would report the hottest engine, which is a load-balance signal, not the pool's share; it would also make a
  server look KV-bound to `tune` when only one engine is. Left out; a per-engine skew field could carry it later.

## Not changed

- `fleetscope/src/calibrate.js: fromVllmMetrics` still sums `kvUsage` (FleetScope's own calibration import). It is
  bundled into `fleetscope/dist/index.html`, which open PR #283 rebuilds; changing it here would conflict. Follow-up.
- A scrape with no KV gauge still reads 0 rather than leaving the field out, as before.
