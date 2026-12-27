# NVIDIA Dynamo on the hybrid timeline

A request can start at an on-prem gateway, wait in an NVIDIA Dynamo deployment in a neocloud, time out there and be
served instead by vLLM on AMD GPUs on-prem. Each stack records its own part on its own clock, under its own ids.
`aiinfra hybrid dynamo` puts the parts on one timeline. For each request it shows:

- the sites and stacks the request touched
- its queue, prefill, KV-transfer and decode spans
- where the time went, by phase and by site

```bash
aiinfra hybrid dynamo --dynamo /tmp/dynamo-request-trace.000000.jsonl.gz \
  --otlp dynamo-traces.json --otlp onprem-traces.json            # one timeline per request
aiinfra hybrid dynamo … --request req-c3                        # one request, every segment
aiinfra hybrid dynamo … --metrics dynamo-metrics.json --metrics onprem-amd=vllm.prom   # site aggregates beside it
aiinfra hybrid dynamo … --known chrony-offsets.json --json
```

Try it on the synthetic example (`examples/dynamo-synthetic-*`, made for these tests; not measured anywhere):

```bash
aiinfra hybrid dynamo --dynamo examples/dynamo-synthetic-request-trace.jsonl \
  --otlp examples/dynamo-synthetic-otlp.json --otlp examples/dynamo-synthetic-other-sites.json \
  --known examples/dynamo-synthetic-known-offsets.json --request req-c3
```

```
req-c3  llama-3.3-70b-instruct  900 ms  onprem/gateway + neocloud/dynamo + onprem-amd/vllm
  where the time went: frontend 491 ms (54.6%) · decode 262 ms (29.1%) · prefill 118 ms (13.1%) · other 14 ms (1.6%) · queue 9 ms (1%) · engine 6 ms (0.7%)
  by site: neocloud 491 ms · onprem-amd 395 ms · onprem 14 ms; cross-site handoff 9 ms
  Dynamo: TTFT –, queue –, prefill –, KV transfer – (estimate), queue depth 41, KV hit –, outcome cancelled; dyn-fe-1's corrected clock (3 ms)
```

In this example, the request spent 491 ms at the Dynamo frontend with no first token and a router queue depth of 41.
The gateway then fell back to the on-prem AMD site, which served it in 395 ms.

## What it reads

| Input | Dynamo 1.8 setting | What it gives |
| --- | --- | --- |
| `--dynamo FILE` | `DYN_REQUEST_TRACE=1`, file sink (default), `jsonl` or `jsonl_gz` | One `request_end` row per request: the frontend's queue, prefill, TTFT, total and estimated KV-transfer times, token counts, KV hit rate, workers, model and the caller's `x-request-id` |
| `--otlp FILE` | `OTEL_EXPORT_ENABLED=true` (or `OTEL_TRACES_EXPORTER=otlp`), through a collector's file exporter | The frontend's `http-request` span and the workers' `handle_payload` spans; spans from every other site in the same or other files |
| `--metrics [SITE=]FILE` | `OTEL_METRICS_EXPORTER=otlp`, or a scrape of `/metrics` | Site-level aggregates (histogram means since each process started, gauges); context only, never joined to a request |

Request trace rows can be one JSON lines file, gzip segments (`.000000.jsonl.gz`; several gzip members in one file
are read), or a JSON array. Other row types (`router_selection`, `request_payload`, `tool_*`) are counted and
skipped. A line that does not parse is counted too, for example a segment cut off when a process stopped. OTLP input
is what `fix-skew` reads: one `ExportTraceServiceRequest`, an array of them, or JSON lines.

`request_payload` rows hold the full OpenAI request and response, so this tool does not read them. Leave them off
(`DYN_REQUEST_TRACE_RECORDS=request_end`) where the trace files leave the site.

Dynamo 1.8's "request-keyed tracing" in the release notes refers to NVTX ranges for Nsight Systems
(`nsys_request_timeline.py`), not to OTLP spans. This tool doesn't read Nsight files.

## Field mapping

Every upstream name the code reads is in this table. The same names are in one place in the code, `FIELDS` and
`METRICS` in [`src/dynamo.mjs`](../src/dynamo.mjs). A test fails if a name there is missing here. A **?** marks a name
not checked against its source in this change.

| Read as | Upstream name | Where | Confirmed in |
| --- | --- | --- | --- |
| row type | `schema` = `dynamo.request.trace.v1`, `event_type` = `request_end` | request trace | [types.rs](https://github.com/ai-dynamo/dynamo/blob/v1.8.0/lib/telemetry/src/request_trace/types.rs), [Request Trace Reference](https://docs.nvidia.com/dynamo/reference/observability/request-traces) |
| row end time | `event_time_unix_ms` | request trace | types.rs |
| Dynamo request id | `request.request_id` | request trace | types.rs |
| join key | `request.x_request_id` | request trace | types.rs; Request Trace Reference ("the key a client uses to join rows to its own records") |
| model | `request.model` | request trace | types.rs |
| received (epoch ms) | `request.request_received_ms` | request trace | [timing.rs](https://github.com/ai-dynamo/dynamo/blob/v1.8.0/lib/frontend/protocols/src/worker/timing.rs) |
| queue | `request.prefill_wait_time_ms`: received to prefill start | request trace | timing.rs |
| prefill | `request.prefill_time_ms`: prefill start to first token | request trace | timing.rs |
| TTFT | `request.ttft_ms` | request trace | timing.rs |
| total | `request.total_time_ms` | request trace | timing.rs |
| inter-token | `request.avg_itl_ms` | request trace | types.rs |
| KV transfer | `request.kv_transfer_estimated_latency_ms`: decode's first token minus prefill complete, an upper bound | request trace | timing.rs; [tracker.rs](https://github.com/ai-dynamo/dynamo/blob/v1.8.0/lib/frontend/protocols/src/request_state/tracker.rs) |
| KV hit rate | `request.kv_hit_rate` (0 to 1) | request trace | timing.rs |
| router queue | `request.queue_depth` | request trace | timing.rs |
| tokens | `request.input_tokens`, `request.output_tokens`, `request.cached_tokens` | request trace | types.rs |
| workers | `request.worker.prefill_worker_id`, `request.worker.decode_worker_id` | request trace | types.rs |
| finish reason | `request.finish_reason_metadata.finish_reason` (value spellings **?**) | request trace | types.rs |
| join key | `x_request_id` | Dynamo span attribute | [logging.rs](https://github.com/ai-dynamo/dynamo/blob/v1.8.0/lib/runtime/src/logging.rs) (`http-request`, `handle_payload`) |
| Dynamo request id | `request_id` | Dynamo span attribute | logging.rs |
| model | `model` | Dynamo span attribute | logging.rs |
| outcome | `request.outcome` (value spellings **?**) | Dynamo span attribute | logging.rs |
| worker phase | `component` (prefill or decode by name) | Dynamo span attribute | logging.rs |
| frontend span | `http-request` (exported as INTERNAL: no `otel.kind`) | Dynamo span name | logging.rs |
| worker span | `handle_payload` (SERVER) | Dynamo span name | logging.rs |
| routing span | `prefill_routing` | Dynamo span name | [Observability Architecture](https://github.com/ai-dynamo/dynamo/blob/v1.8.0/docs/fern/pages/developer-guide/knowledge-base/concepts/observability-architecture.md) |
| join key | `http.request.header.x-request-id` (string[]) | any span | [OpenTelemetry HTTP spans](https://opentelemetry.io/docs/specs/semconv/http/http-spans/) |
| phase | `aiinfra.path.phase`: queue, routing, prefill, kv_transfer, decode, engine | any span | this repository (new) |
| site | `aiinfra.path.site` | any span | this repository ([path-litellm](../src/path-litellm.mjs)) |
| vLLM engine span | `llm_request` | vLLM span name | vLLM `vllm/tracing.py` **?** |
| vLLM queue (s) | `gen_ai.latency.time_in_queue` | vLLM span attribute | vLLM `vllm/tracing.py` **?** |
| vLLM prefill (s) | `gen_ai.latency.time_in_model_prefill` | vLLM span attribute | vLLM `vllm/tracing.py` **?** |
| vLLM decode (s) | `gen_ai.latency.time_in_model_decode` | vLLM span attribute | vLLM `vllm/tracing.py` **?** |

Dynamo's docs say its span names are diagnostic structure, not a stable API. A renamed span loses its phase here
and falls back to `other`. Its time is still counted.

Worker ids are u64. A JSON parser rounds those above 2^53, so they are shown as labels and never used in arithmetic.

### Metrics

Dynamo exports the same metric names over OTLP as at `/metrics`. It only converts types: counters become sums, and
histograms drop `+Inf` and are de-cumulated
([OTLP Metrics Export](https://github.com/ai-dynamo/dynamo/blob/v1.8.0/docs/fern/pages/reference/observability/otlp-metrics-export.mdx)).
So one list serves both inputs. The tool reports any other `dynamo_*` family it sees as a count, so you can see how
much of the export it reads. 1.8 added about 45 families over OTLP, and most of them are not read here.

| Family | What | Confirmed in |
| --- | --- | --- |
| `dynamo_frontend_time_to_first_token_seconds` | TTFT at the frontend | [Metrics Catalog](https://github.com/ai-dynamo/dynamo/blob/v1.8.0/docs/fern/pages/reference/observability/metrics-catalog.mdx) |
| `dynamo_frontend_inter_token_latency_seconds` | inter-token latency | Metrics Catalog |
| `dynamo_frontend_request_duration_seconds` | end-to-end duration | Metrics Catalog |
| `dynamo_frontend_stage_duration_seconds` | `preprocess`, `route`, `transport_roundtrip` | Metrics Catalog |
| `dynamo_frontend_queued_requests` | waiting for a first token (gauge) | Metrics Catalog |
| `dynamo_component_router_kv_transfer_estimated_latency_seconds` | estimated KV transfer, disaggregated only | Metrics Catalog |
| `trtllm_kv_transfer_latency_seconds` | TensorRT-LLM KV transfer (`--publish-per-request-metrics`) | Metrics Catalog |
| `vllm:time_to_first_token_seconds` | TTFT in a vLLM engine | [pinned vLLM names](../../fleetops/tests/fixtures/real/vllm/metric-names.txt) |
| `vllm:request_queue_time_seconds` | queue time in vLLM | pinned vLLM names |
| `vllm:request_prefill_time_seconds` | prefill time in vLLM | pinned vLLM names |
| `vllm:request_decode_time_seconds` | decode time in vLLM | pinned vLLM names |
| `vllm:e2e_request_latency_seconds` | end-to-end latency in vLLM | pinned vLLM names |

A Prometheus text file has no site in it. Name the site with `--metrics SITE=FILE`. For OTLP, the site comes from the
resource: `site` (or `--site-key`), then `service.instance.id`, then `service.name`. Dynamo sets
`service.name=dynamo` and asks for a unique `service.instance.id` per process.

## How the join works

1. **Key.** Every request is keyed by the caller's `x-request-id`. Dynamo mints its own `request_id` and ignores a
   client's `request-id` header, but it carries `x-request-id` through as `x_request_id` on its rows, spans and logs.
   Other sites carry the key on any span as `x_request_id` or as the HTTP semantic convention's captured header
   `http.request.header.x-request-id`. Within one trace, trace context passes the key to every span. Across traces,
   such as two sites that don't share trace context, the key joins them.
2. **Clocks.** All OTLP input goes through the same estimate as [`fix-skew`](CLOCKS.md). Dynamo's `http-request` span
   has no `otel.kind`, so it is exported as INTERNAL, but it is the frontend's ingress. Under a caller's CLIENT span on
   another machine, its four timestamps are an NTP exchange, so it counts as SERVER for the estimate only. Machines
   placed by a two-way exchange, the reference site or `--known` are corrected. A machine with only a one-way bound
   stays as recorded, because a bound puts a span as early as its parent allows. That suits a message hop, but not a
   decode worker whose span starts after prefill. `--one-way-bounds` applies them anyway. A `--known` file is a JSON
   object of machine name → offset in nanoseconds (that machine's clock minus the reference site's), as in
   `examples/dynamo-synthetic-known-offsets.json`; a number or a numeric string. Any other value (`null`, `""`, `"3ms"`)
   is an error naming the entry, in `fix-skew` and the skew-corrector too (exit 2 there).
3. **Rows onto the clock.** A request trace row has no host and no trace id. Its times are moved by the offset of the
   frontend host whose `http-request` span carries the same `request_id` (or, failing that, the same `x_request_id`).
   Without that span, the row stays on the frontend's own clock, and the output says so.
4. **Phases.** A row becomes queue, then prefill, then a first token. In disaggregated serving, the KV transfer is an
   estimated upper bound and runs from the prefill worker's first output to the decode worker's first token. Decode
   follows. These placements are derived from how `tracker.rs` stamps the times, and the output marks them derived or
   estimated. A span's phase comes from `aiinfra.path.phase`, Dynamo's names and components, or its name. vLLM's
   `llm_request` is laid out from its queue, prefill and decode attributes.
5. **Where the time went.** Each instant of the request goes to the most specific phase that covers it, in this order:
   KV transfer, prefill, decode, queue, routing, engine, worker, frontend, other. An instant covered by nothing is
   `untraced`, so the phases add up to the request's wall time. Each instant also goes to the site of that phase. The
   cross-site handoff is the time a CLIENT span spends outside its child on another site. That covers the network,
   the remote ingress and anything untraced in between.

A trace whose spans carry two different keys is left out and counted. A row with no `x_request_id` is shown alone,
under `dynamo:<request_id>`.

## What is validated

- **Tested on synthetic data** (`tests/dynamo.test.mjs`, the `examples/dynamo-synthetic-*` files):
  - every request trace field in the table
  - gzip segments
  - rows on a corrected clock
  - the frontend exchange
  - bound-only machines left as recorded
  - joins by header, by trace context and across traces
  - ambiguous and unkeyed traces
  - attribution that adds up to wall time
  - OTLP, JSON lines and Prometheus metrics
  - the CLI

  The example rows follow the 1.8.0 `types.rs` shapes. The spans use the 1.8.0 span names and attributes.
- **Not validated:**
  - Nothing here has been run on a real Dynamo deployment, real request trace files or a real Dynamo OTLP export.
  - It is not confirmed that a row's `request.request_id` equals the frontend span's `request_id` attribute. Both are
    minted by the frontend, and the `x_request_id` fallback covers the case where they differ.
  - How tracing-opentelemetry types these attributes in a real export (string or int) has not been checked. The
    reader accepts both.
  - The vLLM attribute names marked **?** were not re-checked against vLLM's source for this change.
  - Per-worker load (`GET /loads`), crash-loop status (`component_crash_looping`) and forward-pass-metric traces are
    not read.
