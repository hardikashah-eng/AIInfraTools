# OpenTelemetry GenAI metrics as the serving schema

fleetops' `serving` and `gateway` records are a pool's or a gateway model's rate, token sizes and latency quantiles
over a window. Until now each serving stack needed its own importer: `vllm` for vLLM's names, the remote-write stream
for LiteLLM's. The OpenTelemetry GenAI semantic conventions give these quantities one set of names, and serving stacks
are starting to emit them. llm-d v1.1.0 (December 7, 2026) adds an opt-in mapping of its router metrics to them. So
fleetops reads the GenAI names as a source of its own. Any stack that emits them imports with no adapter:

```bash
fleetops data import genai scrape.prom --before scrape-5m-ago.prom --window 300 --pool chat   # a Prometheus scrape
fleetops data import genai genai-metrics.jsonl                                                 # an OTLP/JSON export
fleetops data import genai genai-metrics.jsonl --kind gateway --gateway epp-chat               # as gateway records
fleetops query schema --dataset serving                                                        # each field's GenAI name
```

The records have the same shape as `data import vllm` writes. A test checks this: a vLLM scrape and the same numbers
under GenAI names give equal records. Only `source` differs. It is `genai-<layer>:<stack>`, for example
`genai-server:vllm` or `genai-client:llm-d-router`. The stack is `--stack`, else `service.name` (or the `job` label),
else `gen_ai.provider.name`. There is one record per model (`gen_ai.request.model`). The pool is `--pool`, else the
model.

The mapping is one table in [`src/genai-metrics.mjs`](../src/genai-metrics.mjs) (`METRICS`). Each name links to where
it was read, so a name that turns out wrong is a one-line fix.

## Version

The table is pinned to **semantic-conventions-genai v0.1.0**, read from `main` on 2026-12-21. This is the first
standalone release: the GenAI conventions moved out of `open-telemetry/semantic-conventions` after v1.41.0, and
opentelemetry.io's GenAI pages now point there. `scripts/check-formats.mjs` (`otel-genai`) reads the same repository,
and `gpu-health/src/metric-renames.mjs` cites the same release. Every GenAI metric is still **Development**
stability, so names and attributes can change in a later release. Two names from semantic-conventions v1.41.0 and
earlier are still read, marked legacy below.

## The mapping

| GenAI metric | Instrument, unit | Layer | fleetops field | vLLM name (`data import vllm`) | llm-d router source (its Collector mapping) |
|---|---|---|---|---|---|
| `gen_ai.server.time_to_first_token` | histogram, s | server | `ttftP50`, `ttftP99` | `vllm:time_to_first_token_seconds` | – |
| `gen_ai.server.time_per_output_token` | histogram, s | server | `tpotP50`, `tpotP99` | `vllm:request_time_per_output_token_seconds` | – |
| `gen_ai.server.request.duration` | histogram, s | server | `rate` (its count), gateway `latencyP50`/`P99` | `vllm:e2e_request_latency_seconds` | – |
| `gen_ai.client.inference.duration` | histogram, s | client | `rate` (its count), gateway `latencyP50`/`P99` | – | `llm_d_epp_request_duration_seconds` |
| `gen_ai.client.inference.time_to_first_chunk` | histogram, s | client | `ttftP50`, `ttftP99` | – | `llm_d_epp_request_ttft_seconds{streaming="true"}` |
| `gen_ai.client.inference.time_per_output_chunk` | histogram, s | client | `tpotP50`, `tpotP99` (per chunk, see below) | – | `llm_d_epp_request_streaming_itl_seconds` |
| `gen_ai.client.inference.operation.input_tokens` | histogram, `{token}` | client | `islMean` (sum / count) | – | `llm_d_epp_request_input_tokens` |
| `gen_ai.client.inference.operation.output_tokens` | histogram, `{token}` | client | `oslMean` (sum / count) | – | `llm_d_epp_request_output_tokens` |
| `gen_ai.client.inference.usage.input_tokens` | counter, `{token}` | client | `islMean` (total / requests), `cachedShare` | `vllm:prompt_tokens_total` | sum of `llm_d_epp_request_input_tokens` |
| `gen_ai.client.inference.usage.output_tokens` | counter, `{token}` | client | `oslMean` (total / requests) | `vllm:generation_tokens_total` | sum of `llm_d_epp_request_output_tokens` |
| `gen_ai.client.inference.usage.cache_read.input_tokens` | counter, `{token}` | client | `cachedShare` (÷ input tokens) | `vllm:prompt_tokens_cached_total` | sum of `llm_d_epp_request_cached_tokens` |
| `gen_ai.client.token.usage` (legacy, ≤ v1.41.0) | histogram, `{token}`, by `gen_ai.token.type` | client | `islMean`, `oslMean` | – | – |
| `gen_ai.client.operation.duration` (legacy, ≤ v1.41.0) | histogram, s | client | `rate`, gateway latency | – | – |

Sources: [metrics.yaml](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/model/gen-ai/metrics.yaml)
(server metrics, client inference durations, bucket advice),
[client-inference.md](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/client-inference.md#metrics)
and the per-metric registry pages (token histograms and counters, their units and attributes),
[CHANGELOG v0.1.0](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/CHANGELOG.md) (the legacy
names and what replaced them), llm-d-router's
[docs/metrics.md](https://github.com/llm-d/llm-d-router/blob/main/docs/metrics.md#opentelemetry-genai-metrics) and
[genai-metrics.yaml](https://github.com/llm-d/llm-d-router/blob/main/config/observability/otel-collector/genai-metrics.yaml)
(PR [#4388](https://github.com/llm-d/llm-d-router/pull/4388), merged November 30, 2026).

Attributes read: `gen_ai.request.model` (else `gen_ai.response.model`, else `model_name`/`model`) for the model,
`gen_ai.provider.name` and `service.name` for the stack, `gen_ai.token.type` on the legacy histogram. Other attributes
(`gen_ai.operation.name`, `gen_ai.token.modality`, `error.type`, `server.address`) are summed over.

How each field is filled, in order of preference:
- **The request count and latencies come from one layer.** By default this is the server layer when the scrape has
  any `gen_ai.server.*` metric, else the client layer. `--layer client` picks the caller's view. The request count is
  the end-to-end histogram's count, else the TTFT histogram's.
- **Token sizes** come from the usage counters divided by requests, as vLLM's prompt and generation totals are. Without
  counters they come from the per-operation histograms (sum / count), then from the legacy histogram.
- **KV usage, running and queued requests** have no GenAI name. Semantic-conventions-genai issue #611 proposes serving-engine
  conventions for them. When the same scrape carries the engine's own gauges, they are read as `data import vllm` reads
  them: `vllm:num_requests_running`, `vllm:gpu_cache_usage_perc` / `vllm:kv_cache_usage_perc`. Dynamo's
  `dynamo_frontend_queued_requests` is read too. Otherwise these fields are absent.

### Server and client layers

`gen_ai.server.*` is what the engine sees. `gen_ai.client.inference.*` is what a caller sees. llm-d's router reports
as a client of the model server it routes to, so its TTFT and duration include flow-control queueing and scheduling.
Its docs keep `gen_ai.server.*` for the engine, which vLLM plans to emit (vllm-project/vllm#51186, not yet checked
here). The layer is in `source`, so the two are not mixed up in a query. Two differences matter when comparing layers:
- `time_per_output_chunk` is per chunk, not per token. One chunk can carry several tokens, so as `tpot*` it reads
  higher than an engine's per-token TPOT.
- llm-d exports `time_to_first_chunk` for streaming responses only, so its count is not the request count. The
  importer counts requests from `gen_ai.client.inference.duration`.

### Spellings read

| Where from | How a name looks |
|---|---|
| OTLP (`resourceMetrics`) | `gen_ai.server.time_to_first_token`: as the conventions name it |
| A Prometheus scrape of the Collector's `prometheus` exporter, or remote write | `gen_ai_server_time_to_first_token_seconds_bucket` / `_sum` / `_count`; `gen_ai_client_inference_usage_input_tokens_total`. Dots become underscores, the unit becomes a suffix (`s` → `_seconds`), `{token}` is dropped, counters get `_total`; attributes become `gen_ai_request_model` and so on ([OTel Prometheus compatibility](https://opentelemetry.io/docs/specs/otel/compatibility/prometheus_and_openmetrics/)) |
| Prometheus 3 with UTF-8 names | `{"gen_ai.server.time_to_first_token_seconds_bucket", "gen_ai.request.model"="m", le="1"}` |
| Dotted names in classic exposition | `gen_ai.server.time_to_first_token_seconds_bucket{…}` |

A name with or without the unit suffix matches, so `gen_ai_server_time_to_first_token_bucket` (no `_seconds`) reads
too. Two OTLP exports of a cumulative series (JSON lines, or `--before`) are read as the difference between them. One
export alone is read as everything since the series' start time. Delta points add up.

## llm-d: turning on its GenAI mapping

These steps follow llm-d-router's
[docs/metrics.md](https://github.com/llm-d/llm-d-router/blob/main/docs/metrics.md#opentelemetry-genai-metrics). That
page is the reference.

- The EPP itself emits no GenAI names. An OpenTelemetry Collector (contrib distribution, **v0.146.0 or later**)
  scrapes the EPP's `/metrics` and exports the request metrics a second time under the GenAI client-inference names.
  It runs with `config/observability/otel-collector/genai-metrics.yaml`. The `llm_d_epp_*` series pass through
  unchanged. There is no Helm toggle.
- Create the ConfigMap from that file and run the Collector Deployment in the router's namespace, with the Role (and,
  while metric authentication is on, the ClusterRole for `/metrics`) that the docs give. It discovers EPP Services
  through EndpointSlices in its own namespace.
- `gen_ai.provider.name` comes from the `llm-d.ai/model-server-type` Service label, which the chart sets from
  `router.modelServers.type`. A pool deployed without the chart needs `GEN_AI_PROVIDER_NAME` on the Collector.
  Without either, nothing is exported.
- It exports OTLP over gRPC to `OTLP_ENDPOINT`. fleetops doesn't take GenAI metrics on its OTLP endpoint yet, so add an
  exporter in a second `--config` file (`otelcol-contrib --config=genai-metrics.yaml --config=overrides.yaml`) and use
  one of these:
  - a `file` exporter (OTLP/JSON lines), then `fleetops data import genai FILE`;
  - a `prometheus` exporter, scraped and imported with `--before`;
  - `prometheusremotewrite` to `fleetops serve`, which streams `gen_ai_server_*` / `gen_ai_client_*` series into serving
    records. This needs the shipped collector's keep-regex to let `gen_ai_.*` through; see below.
- Per llm-d's docs, the mapping differs from the conventions in these ways: histograms keep the EPP's bucket edges;
  `error.type` is not set; a response without `usage` adds no token observation; interrupted or rejected requests are
  not recorded.

## NVIDIA Dynamo

Dynamo 1.8 (GA December 17, 2026) exports 45 more Frontend, transport and runtime metric families over OTLP, per its
[release notes](https://docs.nvidia.com/dynamo/reference/releases/v1-8-0). The release notes, the
[metrics catalog](https://docs.nvidia.com/dynamo/dev/reference/observability/metrics-catalog) and the Kubernetes
observability page show **no `gen_ai.*` names**. Dynamo's metrics are `dynamo_frontend_*`. So the table carries
Dynamo's catalog names as aliases of the matching GenAI metric, read the same way, with `source` `genai-server:dynamo`:

| Dynamo (metrics catalog) | read as |
|---|---|
| `dynamo_frontend_time_to_first_token_seconds` | `gen_ai.server.time_to_first_token` |
| `dynamo_frontend_inter_token_latency_seconds` | `gen_ai.server.time_per_output_token` (per token gap, not per request) |
| `dynamo_frontend_request_duration_seconds` | `gen_ai.server.request.duration` |
| `dynamo_frontend_input_sequence_tokens` / `_output_sequence_tokens` | the per-operation token histograms |
| `dynamo_frontend_queued_requests` | `queued` |

The catalog doesn't say what these names look like over OTLP. The importer reads them in Prometheus text, and in
OTLP/JSON only if the names are the same there (not checked).

## What was tested, and what wasn't

- **Tested, on synthetic data** (`tests/genai-metrics.test.mjs`, fixtures in `tests/fixtures/genai/`, labelled
  SYNTHETIC):
  - a vLLM-named scrape pair and the same numbers under GenAI names give equal serving records;
  - the UTF-8 and dotted spellings read the same;
  - an OTLP/JSON export shaped like llm-d's Collector mapping gives per-model client-layer records: two exports, one
    export since start time, `--before`, delta temporality, `--kind gateway`;
  - the legacy names, Dynamo's aliases, the remote-write stream, and bundle recognition.
- **Not validated** on a live llm-d v1.1.0 Collector, on a live Dynamo 1.8, or on any engine that emits
  `gen_ai.server.*`. The llm-d fixture follows the Collector config's names and attributes but was written by hand,
  and its bucket edges are made up. Before relying on the records, import one real export from your stack and compare
  `rate` and token sizes with the stack's own counters.
- Not done: GenAI histograms over fleetops' own OTLP endpoint (`POST /v1/metrics` still maps gauges and sums to device
  records), and failure rate (`error.type` is not read; llm-d doesn't set it).
