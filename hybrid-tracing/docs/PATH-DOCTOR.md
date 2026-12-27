# Hybrid Path Doctor

`aiinfra hybrid diagnose` is a read-only report for hybrid inference and GPU fabric incidents. It does not deploy,
probe networks, collect payloads, reroute traffic, read provider invoices, or quarantine devices. Export observations
with opaque identifiers and no request or response content.

Start with the packaged synthetic example (no cloud or network access), or read the
[two-site pilot plan](ENTERPRISE-PILOT.md):

```bash
npx aiinfra-tools hybrid demo
npx aiinfra-tools hybrid demo --json
```

Use the low-level commands when inspecting a specific local export or exercising the loopback lab:

```bash
node bin/aiinfra.mjs hybrid diagnose --input hybrid-tracing/examples/path-evidence.json
node validation/hybrid-lab/path-lab.mjs --out /tmp/path-evidence.json
node bin/aiinfra.mjs hybrid diagnose --input /tmp/path-evidence.json
```

The first fixture shows all four report sections, including a disallowed fallback and a combined gateway RPM overage.
The second records real loopback SSE timings using synthetic upstreams and a relay, with an engine delay and an
equally sized delivery delay. It also includes sequential site fallback and missing evidence. The timer starts
at the client and uses first nonempty text content, not headers, a role-only chunk or stream close. It does
**not** exercise live LiteLLM, Redis, WAN or GPU behavior. The original CPU lab still tests its existing
routing scenarios against pinned LiteLLM.

## In the browser

[hybrid-tracing/dist/index.html](../dist/index.html), published as
[Hybrid Path Doctor](https://hardikashah-eng.github.io/AIInfraTools/pathdoctor/#sample), runs the same analysis
(`src/path-report.mjs`, tested to match the CLI's output) on a file you pick or drop: Path Doctor evidence, or a LiteLLM OTel v2 export with an optional
site map. Files are read locally and never sent anywhere; the page's Content-Security-Policy blocks network requests.
`#sample` and `#sample-litellm` open the synthetic examples. Rebuild with `node build.mjs` in `hybrid-tracing/`.

## Inputs and interpretation

All sections are optional. The input's optional `schemaVersion` is `1`. The JSON output preserves missing sections
as null; missing evidence should not be treated as a pass. The CLI exits nonzero on malformed input, not on findings.

- **Paths:** supply `requests` or `otlp`, not both. A request has `id`, `clientFirstContentMs`, and ordered
  `attempts` with `id`, `site`, outcome (`failed`, `succeeded`, or `canceled`), optional `replica`,
  `elapsedMs`, `engineFirstContentMs`, `queueMs`, and independently observed `deliveryMs`. Optional
  `transport` carries `pathId`, `source`, `rttMs`, and `retransmits` for corroboration; no root cause
  is assigned from those counters alone. Use `ordered:false` for hedges, overlapping attempts, or unknown order.
  Engine timing includes queueing, so it is not a GPU execution duration. Delivery can include a relay or gateway.
  `pathOptions.thresholdMs` (default 100) identifies large components; optional `sloMs` separately assesses
  client first-content timing, not completion or token pacing. Missing, overlapping, or unexplained time yields
  `unknown`, not a network diagnosis. Optional clock uncertainty beyond the built-in small rounding tolerance
  should be handled upstream by withholding the component.
- **KV:** supply `kv.samples` and `kv.options.sloMs`. Each pair uses the same model/revision, prompt shape,
  arrival/load, and cache starting state across `colocate`, `move`, and `recompute`. Supply observed
  TTFT for successful requests and full logical-request cost including failures/retries, optionally transfer
  bytes/time/outcome and whether it recomputed. The report compares p99 successful TTFT and cost per SLO-meeting
  request, withholds recommendations on incomplete comparisons, and defaults to at least 100 matched pairs
  and 99% SLO attainment. Do not infer production p99 from the one-pair illustration.
- **Fabric:** supply existing [FleetOps port and collective observations](../../fleetops/docs/FABRIC-STORAGE.md),
  plus topology rows `{job,rank,node,site?,comm?,gpuUuid?,nic?,rail?,switch?,port?}`. Explicit RAS incidents
  use `{t,job,rank,kind,comm?,site?,node?}`, where kind is `timeout`, `failed` or `slow`; use epoch
  seconds for timing and UUID-tagged device event rows such as `{t,gpuUuid,kind:"xid"}`. Inspect coverage:
  a sampled counter reset, absent switch, or ambiguous topology doesn't imply a healthy link. Recurrent
  path/device correlations are leads, not hardware replacement decisions.
- **Fallback:** supply `fallback.requests`, the policy, optional directional USD-per-decimal-GB rate cards,
  and optional `proxyWindows` (see fixture). Record observed destinations and dispatch separately from routing
  intent, non-winning attempt GPU-ms when measured, and non-overlapping transfer observations. Only use an
  empty transfer list when you know there were none. Estimated network charges are not billed charges.
  Combined RPM checks require a complete aligned minute covering every expected proxy; only set
  `expectFullUse` if demand saturates the test and quota is the sole expected gate. A residency
  result applies to observed dispatch only, not a provider's downstream processing.
- **Network:** supply `network.curl` (objects from `curl -w '%{json}'`, each with `from` and `to` site names),
  `network.blackbox` (`{from, to, t?, metrics}` where `metrics` is a blackbox_exporter `/probe` response), or
  `network.samples` already split into `dnsMs`, `connectMs`, `tlsMs`, `serverMs` and `transferMs` (with optional
  `ok`, `error`, `reused`). Each site pair gets phase percentiles (DNS, connect and TLS over the probes that opened a
  new connection, counted in `newConnections`: a reused connection skips them, so its near-zero times would hide a
  slow handshake or a far site; null, and said in the lead, when every probe reused one), failure classes (curl exit
  codes 6, 7, 28 and the TLS family; HTTP 5xx; blackbox failures) and a lead: `failing` (more than 1% failed), `dns`
  (p95 over 50 ms), `handshake` (connect + TLS over 150 ms at p95 with fewer than half the connections reused:
  keep-alive and pooling at the gateway remove it), `distance` (a median TCP connect over 60 ms: about one round
  trip), `server` (the
  destination's time to first byte dominates: over 100 ms at p95, the same floor `pathOptions.thresholdMs` puts on a
  large component, and more than twice the network phases; never attributed to the network), `ok`, or `insufficient` (fewer
  than 20 samples). Thresholds are `network.options`. Probes measure the path a probe took, which may differ from
  production traffic.
- **Storage:** supply `storage.loads` as `{site, fromSite, model, bytes, ms, replica?, store?, t?}` (the site that
  loaded the weights, the site the store is in, and, with `t` in epoch seconds, when the load started), and
  optionally `storage.pricing` in the fallback section's rate-card shape. Each destination and source pair gets the
  bytes pulled, median throughput and load time, an estimated charge, and a lead: `remote-and-slow`, `cross-site`,
  `slow-store` (below `storage.options.minGBps`, default 1 GB/s) or `ok`. With request start times (`requests[].t`)
  and attempt replicas, `coldHits` lists the attempts that landed on a replica while it was still loading.

## OTLP adapter

Pass `otlp` as an array of OTLP/JSON envelopes enriched at the source. Set `aiinfra.path.role` to
`request` on the client span, `attempt` on each distinct LiteLLM upstream attempt span, and `engine` on
the serving span descended from that attempt. Name the content events `aiinfra.first_content` on the client
and engine spans. Set `aiinfra.path.attempt_order` (unique integer sequence), `aiinfra.path.site`, and
`aiinfra.path.outcome` on the attempt. The engine resource's `k8s.pod.name` can identify the replica.
Optional attributes are `aiinfra.path.delivery_ms` and `aiinfra.path.transport.{path_id,source,rtt_ms,retransmits}`
on the attempt and `aiinfra.path.queue_ms` on the engine. Correlate explicit attempt ancestry; don't reuse a
site or replica tag copied from another attempt. Durations from span timestamps are computed within a span's
own clock. Do not compute delivery by subtracting unaligned timestamps or aggregate percentiles. Plain OTLP
without the request/attempt markers doesn't create path evidence.

For Kong → LiteLLM → llm-d → vLLM/SGLang, leave auth with Kong, quotas and attempt tracing with LiteLLM,
and replica selection with llm-d. Before integrating an engine/connector version, check one direct and one
via-gateway streaming request for trace propagation, actual replica labels, and whether timing evidence survives
fallback or cancellation. The input format is not a claim that vendor defaults emit these fields.

## Live qualification still required

1. On disposable CPU infrastructure, run the existing LiteLLM lab alongside the new SSE test. Use two actual
   proxy replicas and the intended Redis configuration to fill the combined-window report. Repeat with no
   shared state as a control. Run controlled directional impairment and an actual unhealthy-route/fallback
   exercise in a private lab before calling WAN attribution verified.
2. On a disposable GPU deployment, measure one direct and one proxied vLLM stream, then paired placement
   arms at the same load, prompt shape, and cache starting state. Capture connector metrics as auxiliary
   evidence, record the model and engine revisions, and hold back a cohort for replay in FleetScope.
3. For fabric validation, use multiple nodes and known topology. Compare benign collective runs with
   incident evidence and preserve absent NIC or switch visibility. Compare observed network costs with
   same-window invoices before using them for cost claims. Don't infer production adoption from this lab.

### Native LiteLLM v2 preflight

For [LiteLLM OTel v2](https://docs.litellm.ai/docs/observability/opentelemetry_v2),
export saved OTLP/JSON (one envelope or an array) with message capture disabled.
A local site map is optional: e.g. `{"gpu-a.internal:443":"on-prem","provider.example":"cloud"}`.

```bash
aiinfra hybrid doctor --input trace.json --sites sites.json
aiinfra hybrid diagnose --preset litellm-v2 --input trace.json --sites sites.json
```

A synthetic export and site map to try it on are in `hybrid-tracing/examples/` (`litellm-v2-trace.json`,
`litellm-sites.json`). Over MCP, the same commands are the `hybrid_doctor` and `hybrid_diagnose` tools; as an
Agent Skill, [hybrid-path-doctor](../../skills/hybrid-path-doctor/SKILL.md).

Use `--service NAME` if the resource’s `service.name` is not `litellm`. Doctor
prints attempt visibility, timing coverage and next steps; add `--json` for
machine-readable output. This preset retains ordered, nonoverlapping retry and
fallback spans under one gateway HTTP server span. It exports mapped site names,
not destination hostnames, prompts, arguments or error messages.
Identical span retransmissions are deduplicated; a conflicting record for the
same trace/span ID makes that trace ambiguous and excludes it from diagnosis. An unmapped
attempt remains visible. The adapter will not infer success from a missing
error, use gateway duration as client TTFT, or call missing delivery time WAN
delay. Optional existing evidence markers still provide client/engine timing.

Qualification: a local CPU-only LiteLLM 1.112.1 run used two stand-in
providers (503, then 200) and a local OTLP receiver. The native export yielded
one gateway request and two ordered, mapped attempts; client, engine, and
delivery timing were all correctly reported as missing. This verifies the
metadata mapping for that proxy version and setup, not live serving timings.

## Provider evidence: dispatch vs. Bedrock execution

```sh
node bin/aiinfra.mjs hybrid diagnose --input hybrid-tracing/examples/bedrock-processing.json --json
```

This synthetic report allows gateway dispatch in `us-west-2` but withholds placement because AWS evidence puts
execution in `us-east-1`. This mode is opt-in: provide `fallback.cloudtrail` (records or `{Records:[...]}`),
a class's separate `allowedProcessing` patterns, and per-attempt `bedrock:{account,requestId}` from the exporter.
The account and request ID may be replaced with consistent opaque aliases throughout an export. Provide only
metadata: event source, operation, type, request ID, recipient account, and the documented completion details.
Do not include identities, payloads, or credentials. The output does not echo the join IDs or raw events.

For the two Bedrock Runtime streaming operations, the [AWS CloudTrail contract](https://docs.aws.amazon.com/bedrock/latest/userguide/logging-using-cloudtrail.html#logging-using-cloudtrail-stream-completion)
joins a same-account API call to a completion by parent request ID; the distinct `inferenceRegion` is the
evidence, not `awsRegion`. Identical findings from management/data copies do not add attempts. Missing,
contradictory, or ambiguously bound evidence is unknown. Imported records are not independently authenticated.
A passing policy gate is not a placement recommendation or a provider compliance guarantee. When the gate is
withheld, the report clears KV recommendations and break-even brackets. It can be included in the existing
`aiinfra inference evidence` pack. This is an offline fixture and parser, not live LiteLLM-to-AWS qualification.
