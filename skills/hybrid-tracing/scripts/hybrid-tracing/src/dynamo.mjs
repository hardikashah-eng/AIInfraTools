// NVIDIA Dynamo telemetry on the hybrid timeline: one request followed across a Dynamo site and a non-NVIDIA site
// (vLLM or llm-d on AMD or Intel) on one clock.
//
// Dynamo 1.8 writes three things this reads:
//   request trace rows   `dynamo.request.trace.v1` JSON lines (DYN_REQUEST_TRACE=1): one `request_end` row per
//                        request with the frontend's timing (queue, prefill, TTFT, total, estimated KV transfer), the
//                        model and the caller's x-request-id
//   OTLP traces          the frontend's `http-request` span and the workers' `handle_payload` spans, with
//                        `x_request_id` and `request_id` attributes
//   metrics              the same names over OTLP and Prometheus (aggregates; context, not per request)
// The join key across sites is the caller's x-request-id: Dynamo mints its own request_id and ignores a client's, so
// x_request_id is the only key another site can share. Within one trace, trace context carries the key to every span.
// Every upstream name read is in FIELDS below, with where it was confirmed; docs/DYNAMO.md prints the same table.
import zlib from 'node:zlib';
import { DOMAIN_KEYS, apply, collect, estimate, kindOf, KIND, violations } from './skew.mjs';

export const SCHEMA = 'dynamo.request.trace.v1';
const V180 = 'ai-dynamo/dynamo v1.8.0';
// [internal name, upstream name, surface, confirmed in]. A `?` in confirmed marks a name not checked against the source.
export const FIELDS = [
  ['schema', 'schema', 'request trace', `${V180} lib/telemetry/src/request_trace/types.rs`],
  ['eventType', 'event_type', 'request trace', `${V180} types.rs (request_end, tool_*, request_payload, router_selection)`],
  ['eventMs', 'event_time_unix_ms', 'request trace', `${V180} types.rs`],
  ['requestId', 'request.request_id', 'request trace', `${V180} types.rs`],
  ['xRequestId', 'request.x_request_id', 'request trace', `${V180} types.rs; docs reference/observability/request-traces`],
  ['model', 'request.model', 'request trace', `${V180} types.rs`],
  ['receivedMs', 'request.request_received_ms', 'request trace', `${V180} lib/frontend/protocols/src/worker/timing.rs (epoch ms)`],
  ['queueMs', 'request.prefill_wait_time_ms', 'request trace', `${V180} timing.rs (received to prefill start)`],
  ['prefillMs', 'request.prefill_time_ms', 'request trace', `${V180} timing.rs (prefill start to first token)`],
  ['ttftMs', 'request.ttft_ms', 'request trace', `${V180} timing.rs`],
  ['totalMs', 'request.total_time_ms', 'request trace', `${V180} timing.rs`],
  ['avgItlMs', 'request.avg_itl_ms', 'request trace', `${V180} types.rs`],
  ['kvTransferMs', 'request.kv_transfer_estimated_latency_ms', 'request trace', `${V180} timing.rs (decode first token minus prefill complete; upper bound)`],
  ['kvHitRate', 'request.kv_hit_rate', 'request trace', `${V180} timing.rs (0 to 1)`],
  ['queueDepth', 'request.queue_depth', 'request trace', `${V180} timing.rs (router queue at routing time)`],
  ['inputTokens', 'request.input_tokens', 'request trace', `${V180} types.rs`],
  ['outputTokens', 'request.output_tokens', 'request trace', `${V180} types.rs`],
  ['cachedTokens', 'request.cached_tokens', 'request trace', `${V180} types.rs`],
  ['prefillWorker', 'request.worker.prefill_worker_id', 'request trace', `${V180} types.rs`],
  ['decodeWorker', 'request.worker.decode_worker_id', 'request trace', `${V180} types.rs`],
  ['finishReason', 'request.finish_reason_metadata.finish_reason', 'request trace', `${V180} types.rs (value spellings not checked?)`],
  ['spanXRequestId', 'x_request_id', 'Dynamo OTLP span', `${V180} lib/runtime/src/logging.rs (http-request, handle_payload)`],
  ['spanRequestId', 'request_id', 'Dynamo OTLP span', `${V180} logging.rs`],
  ['spanModel', 'model', 'Dynamo OTLP span', `${V180} logging.rs (http-request)`],
  ['spanOutcome', 'request.outcome', 'Dynamo OTLP span', `${V180} logging.rs (http-request; value spellings not checked?)`],
  ['spanComponent', 'component', 'Dynamo OTLP span', `${V180} logging.rs (handle_payload)`],
  ['frontendSpan', 'http-request', 'Dynamo OTLP span name', `${V180} logging.rs; docs say span names are not a stable API`],
  ['workerSpan', 'handle_payload', 'Dynamo OTLP span name', `${V180} logging.rs`],
  ['routingSpan', 'prefill_routing', 'Dynamo OTLP span name', `${V180} docs observability-architecture.md`],
  ['headerXRequestId', 'http.request.header.x-request-id', 'any OTLP span (string[])', 'opentelemetry.io semconv HTTP spans'],
  ['spanPhase', 'aiinfra.path.phase', 'any OTLP span', 'this repository (new): queue, routing, prefill, kv_transfer, decode, engine'],
  ['spanSite', 'aiinfra.path.site', 'any OTLP span', 'this repository (path-litellm)'],
  ['vllmSpan', 'llm_request', 'vLLM OTLP span name', 'vLLM vllm/tracing.py, not re-checked in this change?'],
  ['vllmQueueS', 'gen_ai.latency.time_in_queue', 'vLLM OTLP span (s)', 'vLLM vllm/tracing.py, not re-checked in this change?'],
  ['vllmPrefillS', 'gen_ai.latency.time_in_model_prefill', 'vLLM OTLP span (s)', 'vLLM vllm/tracing.py, not re-checked in this change?'],
  ['vllmDecodeS', 'gen_ai.latency.time_in_model_decode', 'vLLM OTLP span (s)', 'vLLM vllm/tracing.py, not re-checked in this change?'],
];
const F = Object.fromEntries(FIELDS.map(([k, v]) => [k, v]));

// Metric families read for site context, [name, what, confirmed in]. Names are identical at /metrics and over OTLP.
export const METRICS = [
  ['dynamo_frontend_time_to_first_token_seconds', 'TTFT at the Dynamo frontend', `${V180} docs reference/observability/metrics-catalog`],
  ['dynamo_frontend_inter_token_latency_seconds', 'inter-token latency at the Dynamo frontend', `${V180} metrics-catalog`],
  ['dynamo_frontend_request_duration_seconds', 'end-to-end request duration at the Dynamo frontend', `${V180} metrics-catalog`],
  ['dynamo_frontend_stage_duration_seconds', 'frontend stage time (stage: preprocess, route, transport_roundtrip)', `${V180} metrics-catalog`],
  ['dynamo_frontend_queued_requests', 'requests waiting for their first token (gauge)', `${V180} metrics-catalog`],
  ['dynamo_component_router_kv_transfer_estimated_latency_seconds', 'estimated KV transfer, prefill to decode (disaggregated only)', `${V180} metrics-catalog`],
  ['trtllm_kv_transfer_latency_seconds', 'TensorRT-LLM KV transfer per request (needs --publish-per-request-metrics)', `${V180} metrics-catalog`],
  ['vllm:time_to_first_token_seconds', 'TTFT in a vLLM engine', 'fleetops/tests/fixtures/real/vllm/metric-names.txt'],
  ['vllm:request_queue_time_seconds', 'queue time in a vLLM engine', 'metric-names.txt'],
  ['vllm:request_prefill_time_seconds', 'prefill time in a vLLM engine', 'metric-names.txt'],
  ['vllm:request_decode_time_seconds', 'decode time in a vLLM engine', 'metric-names.txt'],
  ['vllm:e2e_request_latency_seconds', 'end-to-end latency in a vLLM engine', 'metric-names.txt'],
];
const METRIC_NAMES = new Set(METRICS.map(m => m[0]));

// When two spans cover the same instant, the more specific phase gets the time.
export const PHASES = ['kv_transfer', 'prefill', 'decode', 'queue', 'routing', 'engine', 'worker', 'frontend', 'other'];
const DYNAMO_SPANS = new Set([F.frontendSpan, F.workerSpan, F.routingSpan]);
const SERVING = new Set(PHASES.filter(p => p !== 'other'));
const DYNAMO_SUMMARY = ['requestId', 'ttftMs', 'totalMs', 'queueMs', 'prefillMs', 'kvTransferMs', 'avgItlMs', 'kvHitRate', 'queueDepth',
  'inputTokens', 'outputTokens', 'cachedTokens', 'prefillWorker', 'decodeWorker', 'finishReason'];

const num = v => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && Number.isFinite(Number(v)) ? Number(v) : null;
const str = v => typeof v === 'string' && v !== '' ? v : typeof v === 'number' ? String(v) : null;
const at = (o, path) => path.split('.').reduce((x, k) => (x !== null && typeof x === 'object' ? x[k] : undefined), o);
const val = v => {
  if (!v || typeof v !== 'object') return undefined;
  if (v.arrayValue) return (v.arrayValue.values || []).map(val);
  for (const k of ['stringValue', 'intValue', 'doubleValue', 'boolValue']) if (k in v) return v[k];
  return undefined;
};
const attrMap = list => Object.fromEntries((list || []).map(a => [a.key, val(a.value)]));
const first = v => str(Array.isArray(v) ? v[0] : v);
const r3 = x => Math.round(x * 1000) / 1000;

// ---- request trace rows ------------------------------------------------------------------------------------------
// A file as written (`jsonl`, or `jsonl_gz` segments: one gzip member or several), a JSON array, or parsed records.
export function readRequestTrace(input) {
  let text = input;
  if (Buffer.isBuffer(input)) text = (input[0] === 0x1f && input[1] === 0x8b ? zlib.gunzipSync(input) : input).toString('utf8');
  const counts = { lines: 0, badLines: 0, otherSchema: 0, otherEvents: {}, noRequestId: 0 };
  let records;
  if (Array.isArray(text)) records = text;
  else {
    const t = String(text).trim();
    records = [];
    if (t.startsWith('[')) records = JSON.parse(t);
    else for (const line of t.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { records.push(JSON.parse(line)); } catch { counts.badLines++; } // a segment cut mid-line at rotation or a crash
    }
  }
  const rows = [];
  for (const rec of records) {
    counts.lines++;
    if (!rec || rec.schema !== SCHEMA) { counts.otherSchema++; continue; }
    if (rec.event_type !== 'request_end') { counts.otherEvents[rec.event_type] = (counts.otherEvents[rec.event_type] || 0) + 1; continue; }
    const row = {};
    for (const [k, path] of FIELDS.filter(f => f[2] === 'request trace').map(f => [f[0], f[1]])) {
      if (k === 'schema' || k === 'eventType') continue;
      const v = at(rec, path);
      // worker ids are u64: above 2^53 JSON.parse rounds them, so they are labels here, never arithmetic
      row[k] = ['requestId', 'xRequestId', 'model', 'finishReason', 'prefillWorker', 'decodeWorker'].includes(k) ? str(v) : num(v);
    }
    if (!row.requestId) { counts.noRequestId++; continue; }
    rows.push(row);
  }
  return { rows, counts };
}

// A row's phases on the frontend's clock (epoch ms). In disaggregated serving the prefill worker's first output sets
// ttft; the KV transfer runs from there until the decode worker's first token (an upper bound), then decode.
export function rowSegments(row, { site = 'dynamo', shiftMs = 0 } = {}) {
  const base = row.receivedMs ?? (row.eventMs !== null && row.totalMs !== null ? row.eventMs - row.totalMs : null);
  if (base === null) return [];
  const b = base - shiftMs, out = [];
  const seg = (phase, start, end, extra = {}) => { if (end >= start) out.push({ site, stack: 'dynamo', phase, name: `request_end ${phase}`, start, end, source: 'request-trace', ...extra }); };
  if (row.totalMs !== null) seg('frontend', b, b + row.totalMs);
  if (row.queueMs !== null) seg('queue', b, b + row.queueMs);
  let firstToken = row.ttftMs !== null ? b + row.ttftMs : null;
  if (row.queueMs !== null && row.prefillMs !== null) {
    seg('prefill', b + row.queueMs, b + row.queueMs + row.prefillMs);
    firstToken ??= b + row.queueMs + row.prefillMs;
  } else if (row.queueMs !== null && firstToken !== null) seg('prefill', b + row.queueMs, firstToken, { derived: true });
  if (firstToken !== null && row.kvTransferMs !== null) seg('kv_transfer', firstToken, firstToken + row.kvTransferMs, { estimated: 'upper bound' });
  if (firstToken !== null && row.totalMs !== null) seg('decode', firstToken + (row.kvTransferMs ?? 0), b + row.totalMs);
  return out;
}

// ---- OTLP spans --------------------------------------------------------------------------------------------------
function spanRecords(requests, siteKey) {
  const out = [];
  for (const req of requests) for (const rs of req.resourceSpans || []) {
    const ra = attrMap(rs.resource && rs.resource.attributes);
    const dk = DOMAIN_KEYS.find(k => ra[k] != null && ra[k] !== '');
    for (const ss of rs.scopeSpans || []) for (const sp of ss.spans || []) {
      if (sp.startTimeUnixNano == null || sp.endTimeUnixNano == null) continue;
      const a = attrMap(sp.attributes), service = str(ra['service.name']) || '';
      const ms = ns => Number(BigInt(ns) / 1000n) / 1000; // µs-exact epoch ms
      const s = { traceId: sp.traceId, spanId: sp.spanId, parent: sp.parentSpanId || '', kind: kindOf(sp.kind), name: sp.name || '', a,
        start: ms(sp.startTimeUnixNano), end: ms(sp.endTimeUnixNano), domain: dk ? String(ra[dk]) : 'unknown',
        site: str(a[F.spanSite]) || str(ra[siteKey]) || '', service, synthetic: ra['aiinfra.evidence'] === 'synthetic' };
      s.stack = str(ra['aiinfra.stack']) || (DYNAMO_SPANS.has(s.name) || /^dynamo/i.test(service) ? 'dynamo'
        : /llm-?d/i.test(service) ? 'llm-d' : s.name === F.vllmSpan || /vllm/i.test(service) ? 'vllm' : /sglang/i.test(service) ? 'sglang' : service || 'unknown');
      s.phase = phaseOf(s);
      out.push(s);
    }
  }
  return out;
}
function phaseOf(s) {
  const p = str(s.a[F.spanPhase]);
  if (p && PHASES.includes(p)) return p;
  if (s.stack === 'dynamo' && s.name === F.frontendSpan) return 'frontend';
  if (s.name === F.workerSpan) { const c = str(s.a[F.spanComponent]) || ''; return /prefill/i.test(c) ? 'prefill' : /decode/i.test(c) ? 'decode' : 'worker'; }
  if (/rout/i.test(s.name)) return 'routing';
  if (/kv|nixl|transfer/i.test(s.name)) return 'kv_transfer';
  if (/prefill/i.test(s.name)) return 'prefill';
  if (/decode/i.test(s.name)) return 'decode';
  if (/queue/i.test(s.name)) return 'queue';
  return s.name === F.vllmSpan ? 'engine' : 'other';
}
const segOf = s => ({ site: s.site, stack: s.stack, phase: s.phase, name: s.name, start: s.start, end: s.end, source: 'otlp' });
// vLLM's own span records queue, prefill and decode durations; they are laid end to end from the span's start.
function engineSegments(s) {
  const q = num(s.a[F.vllmQueueS]), p = num(s.a[F.vllmPrefillS]), d = num(s.a[F.vllmDecodeS]), out = [];
  if (s.name !== F.vllmSpan || q === null) return out;
  let t = s.start;
  for (const [phase, sec] of [['queue', q], ['prefill', p], ['decode', d]]) {
    if (sec === null) break;
    out.push({ site: s.site, stack: s.stack, phase, name: `${s.name} ${phase}`, start: t, end: t + sec * 1000, source: 'otlp', derived: true });
    t += sec * 1000;
  }
  return out;
}
const keyOf = s => str(s.a[F.spanXRequestId]) || first(s.a[F.headerXRequestId]);

// Each instant of the request goes to the most specific phase covering it; instants covered by nothing are untraced.
export function attribute(segs) {
  const cuts = [...new Set(segs.flatMap(s => [s.start, s.end]))].sort((x, y) => x - y);
  const byPhase = {}, bySite = {};
  for (let i = 0; i + 1 < cuts.length; i++) {
    const [lo, hi] = [cuts[i], cuts[i + 1]];
    const cover = segs.filter(s => s.start <= lo && s.end >= hi).sort((x, y) => PHASES.indexOf(x.phase) - PHASES.indexOf(y.phase));
    const phase = cover.length ? cover[0].phase : 'untraced', site = cover.length ? cover[0].site || 'unlabelled' : 'untraced';
    byPhase[phase] = (byPhase[phase] || 0) + hi - lo;
    bySite[site] = (bySite[site] || 0) + hi - lo;
  }
  const total = cuts.length ? cuts.at(-1) - cuts[0] : 0;
  const list = o => Object.entries(o).map(([k, ms]) => ({ k, ms: r3(ms), pct: Math.round(1000 * ms / total) / 10 })).sort((x, y) => y.ms - x.ms);
  return { totalMs: r3(total), byPhase: list(byPhase).map(({ k, ...r }) => ({ phase: k, ...r })), bySite: list(bySite).map(({ k, ...r }) => ({ site: k, ...r })) };
}

// ---- the join ----------------------------------------------------------------------------------------------------
// rows: from readRequestTrace; requests: OTLP/JSON trace exports from every site (Dynamo's included). The exports
// are skew-corrected in place (skew.mjs), and each row is shifted by its frontend host's offset when that host's
// http-request span is in the export.
export function joinDynamo({ rows = [], requests = [], metrics = null } = {}, opts = {}) {
  const siteKey = opts.siteKey || 'site';
  // Dynamo's http-request span has no otel.kind, so it exports as INTERNAL, but it is the frontend's ingress: under a
  // caller's CLIENT span on another machine its four timestamps are an NTP exchange. It is marked SERVER for the
  // estimate only (opts.frontendExchange === false keeps it a one-way bound), then restored.
  const marked = [];
  if (opts.frontendExchange !== false) for (const req of requests) for (const rs of req.resourceSpans || []) for (const ss of rs.scopeSpans || []) for (const sp of ss.spans || []) {
    if (sp.name === F.frontendSpan && kindOf(sp.kind) === KIND.INTERNAL && (sp.attributes || []).some(a => a.key === F.spanRequestId)) { marked.push([sp, sp.kind]); sp.kind = KIND.SERVER; }
  }
  // A one-way bound places a span as early as its parent allows. That suits a message hop, not a worker span that starts
  // well after the frontend's (decode starts after prefill): bound-only machines stay as recorded unless asked.
  let skew = null;
  if (requests.length) {
    const recs = collect(requests, { siteKey }), before = violations(recs);
    const est = estimate(recs, { refSite: opts.refSite ?? 'onprem', known: opts.known });
    const use = new Set(['reference', 'two-way', 'measured', ...(opts.oneWayBounds ? ['bound'] : [])]);
    const domains = est.rows.map(d => use.has(d.method) ? d : { ...d, offsetNs: null, leftAsRecorded: d.method });
    const offsets = Object.fromEntries(domains.filter(d => d.offsetNs !== null).map(d => [d.domain, d.offsetNs]));
    if (!opts.noSkew) apply(recs, offsets);
    skew = { corrected: !opts.noSkew, frontendExchanges: marked.length, before, after: violations(collect(requests, { siteKey })), domains, offsets };
  }
  for (const [sp, kind] of marked) sp.kind = kind;
  const spans = spanRecords(requests, siteKey);
  const traceKeys = new Map(), traces = new Set(spans.map(s => s.traceId));
  for (const s of spans) { const k = keyOf(s); if (k) { if (!traceKeys.has(s.traceId)) traceKeys.set(s.traceId, new Set()); traceKeys.get(s.traceId).add(k); } }
  const keyOfTrace = id => (traceKeys.get(id) && traceKeys.get(id).size === 1 ? [...traceKeys.get(id)][0] : null);
  const fronts = { byId: new Map(), byKey: new Map() };
  const index = (m, k, s) => { if (k) { if (!m.has(k)) m.set(k, []); m.get(k).push(s); } };
  for (const s of spans) if (s.stack === 'dynamo' && s.name === F.frontendSpan) { index(fronts.byId, str(s.a[F.spanRequestId]), s); index(fronts.byKey, keyOfTrace(s.traceId), s); }
  const only = list => (list && list.length === 1 ? list[0] : null);
  const groups = new Map();
  const group = k => { if (!groups.has(k)) groups.set(k, { key: k, model: null, segs: [], spans: [], rows: 0, dynamo: null, traces: new Set(), clock: [] }); return groups.get(k); };
  for (const s of spans) {
    const k = keyOfTrace(s.traceId);
    if (!k) continue;
    const g = group(k);
    g.traces.add(s.traceId); g.spans.push(s); g.segs.push(segOf(s), ...engineSegments(s));
    g.model ??= str(s.a[F.spanModel]) || str(s.a['gen_ai.request.model']);
  }
  const checks = { rows: rows.length, rowsWithoutXRequestId: 0, rowsWithoutFrontendSpan: 0, rowsClockShifted: 0, rowsWithoutTiming: 0, duplicateRowKeys: 0 };
  for (const r of rows) {
    const fe = only(fronts.byId.get(r.requestId)) || (r.xRequestId ? only(fronts.byKey.get(r.xRequestId)) : null);
    let key = r.xRequestId || (fe && keyOfTrace(fe.traceId));
    if (!r.xRequestId) checks.rowsWithoutXRequestId++;
    if (!key) key = `dynamo:${r.requestId}`;
    const off = fe && skew && skew.corrected ? skew.offsets[fe.domain] : undefined;
    if (!fe) checks.rowsWithoutFrontendSpan++;
    else if (off) checks.rowsClockShifted++;
    const g = group(key);
    if (g.rows) checks.duplicateRowKeys++;
    g.rows++; g.model ??= r.model;
    if (!g.dynamo) g.dynamo = Object.fromEntries(DYNAMO_SUMMARY.map(k => [k, r[k]]));
    g.clock.push(!fe ? 'frontend clock, uncorrected (no http-request span)' : off == null ? `uncorrected (${fe.domain} not placed)` : `${fe.domain}'s corrected clock (${r3(off / 1e6)} ms)`);
    const rs = rowSegments(r, { site: (fe && fe.site) || opts.dynamoSite || 'dynamo', shiftMs: off ? off / 1e6 : 0 });
    if (!rs.length) checks.rowsWithoutTiming++;
    g.segs.push(...rs);
  }
  const out = [...groups.values()].filter(g => g.segs.length).map(g => {
    const segs = g.segs.slice().sort((x, y) => x.start - y.start || PHASES.indexOf(x.phase) - PHASES.indexOf(y.phase)), t0 = segs[0].start;
    const siteStacks = [...new Set(segs.map(s => `${s.site || 'unlabelled'}\u0000${s.stack}`))].map(x => { const [site, stack] = x.split('\u0000'); return { site, stack }; });
    // time a calling span spends outside its child on another site: network, the remote ingress and anything untraced
    let handoffMs = 0;
    const byId = new Map(g.spans.map(s => [s.traceId + '/' + s.spanId, s]));
    for (const c of g.spans) {
      const p = byId.get(c.traceId + '/' + c.parent);
      if (p && p.site !== c.site && p.kind === KIND.CLIENT && c.start >= p.start && c.end <= p.end) handoffMs += (p.end - p.start) - (c.end - c.start);
    }
    const serving = [...new Set(g.segs.filter(s => SERVING.has(s.phase)).map(s => s.stack))].sort();
    const outcome = g.spans.map(s => str(s.a[F.spanOutcome])).find(Boolean) || null;
    return { key: g.key, model: g.model, crossSite: new Set(siteStacks.map(x => x.site)).size > 1, sites: siteStacks, servingStacks: serving,
      dynamo: g.dynamo ? { ...g.dynamo, outcome, rows: g.rows, clock: g.clock } : null, traces: g.traces.size, startUnixMs: r3(t0),
      crossSiteHandoffMs: r3(handoffMs), ...attribute(g.segs),
      segments: segs.map(s => ({ ...s, start: r3(s.start - t0), end: r3(s.end - t0), ms: r3(s.end - s.start) })) };
  }).sort((x, y) => x.startUnixMs - y.startUnixMs);
  const unkeyed = [...traces].filter(id => !traceKeys.has(id)).length, ambiguous = [...traceKeys.values()].filter(k => k.size > 1).length;
  Object.assign(checks, { spans: spans.length, traces: traces.size, requests: out.length, crossSite: out.filter(r => r.crossSite).length,
    dynamoAndOtherEngine: out.filter(r => r.servingStacks.includes('dynamo') && r.servingStacks.length > 1).length, unkeyedTraces: unkeyed, ambiguousTraces: ambiguous,
    domainsAsRecorded: skew ? skew.domains.filter(r => r.offsetNs === null).map(r => r.domain) : [] });
  const next = [];
  if (!rows.length) next.push('Turn on Dynamo request traces (DYN_REQUEST_TRACE=1) for queue, prefill, KV-transfer and decode time per request.');
  if (checks.rowsWithoutXRequestId) next.push('Send an x-request-id header from the client or gateway: Dynamo records it as x_request_id, the only key that joins its rows to other sites.');
  if (unkeyed) next.push('Record x-request-id on the other sites (http.request.header.x-request-id, captured by the SDK), or propagate trace context from one gateway.');
  if (checks.rowsWithoutFrontendSpan && rows.length) next.push('Export Dynamo traces too (OTEL_EXPORT_ENABLED=true): without the frontend\'s http-request span, request trace rows stay on the frontend\'s own clock.');
  if (ambiguous) next.push('Some traces carry more than one x-request-id; they were left out. Give each request its own trace.');
  if (checks.domainsAsRecorded.length) next.push(`Machines with no two-way exchange are left as recorded (${checks.domainsAsRecorded.join(', ')}): pass --known with chrony's offsets, or --one-way-bounds.`);
  return { schemaVersion: 1, evidenceClass: spans.some(s => s.synthetic) ? 'synthetic' : 'as supplied',
    skew: skew && { corrected: skew.corrected, frontendExchanges: skew.frontendExchanges, before: skew.before, after: skew.after, domains: skew.domains }, requests: out, metrics, checks, next };
}

// ---- metrics -----------------------------------------------------------------------------------------------------
// OTLP/JSON metrics (ExportMetricsServiceRequest, an array or JSON lines) or Prometheus text. Histograms give count
// and mean since the process started; gauges their last value. Aggregates per site and label set, not per request.
export function readMetrics(text, { site = 'unlabelled', siteKey = 'site' } = {}) {
  const t = String(text).trim(), acc = new Map();
  let otlp = null;
  try { const j = JSON.parse(t); otlp = Array.isArray(j) ? j : [j]; } catch { otlp = t.startsWith('{') ? t.split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l)) : null; }
  const otherDynamo = new Set();
  const add = (where, name, labels, kind, count, sum, value) => {
    if (!METRIC_NAMES.has(name)) { if (/^dynamo_/.test(name)) otherDynamo.add(name); return; }
    const lab = Object.entries(labels).filter(([k]) => ['model', 'stage', 'model_name'].includes(k)).map(([k, v]) => `${k}=${v}`).sort().join(',');
    const k = [where, name, lab].join('\u0000');
    if (!acc.has(k)) acc.set(k, { site: where, name, labels: lab, kind, count: 0, sum: 0, value: null });
    const e = acc.get(k);
    if (kind === 'histogram') { e.count += count; e.sum += sum; } else e.value = value;
  };
  if (otlp && otlp.every(x => x && Array.isArray(x.resourceMetrics))) {
    for (const req of otlp) for (const rm of req.resourceMetrics) {
      const ra = attrMap(rm.resource && rm.resource.attributes);
      const where = str(ra[siteKey]) || str(ra['service.instance.id']) || str(ra['service.name']) || site;
      for (const sm of rm.scopeMetrics || []) for (const m of sm.metrics || []) {
        if (m.histogram) for (const dp of m.histogram.dataPoints || []) add(where, m.name, attrMap(dp.attributes), 'histogram', num(dp.count) || 0, num(dp.sum) || 0);
        for (const g of [m.gauge, m.sum].filter(Boolean)) for (const dp of g.dataPoints || []) add(where, m.name, attrMap(dp.attributes), 'gauge', 0, 0, num(dp.asDouble ?? dp.asInt));
      }
    }
  } else {
    if (otlp) throw new Error('metrics: expected OTLP/JSON (resourceMetrics) or Prometheus text');
    const parts = new Map();
    for (const line of t.split(/\r?\n/)) {
      const m = line.match(/^([a-zA-Z_:][\w:]*?)(_sum|_count|_bucket)?(\{[^}]*\})?\s+(\S+)/);
      if (!m || line.startsWith('#') || m[2] === '_bucket') continue;
      const labels = Object.fromEntries([...(m[3] || '').matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)].map(x => [x[1], x[2]]));
      if (!m[2]) { add(site, m[1], labels, 'gauge', 0, 0, num(m[4])); continue; }
      const k = m[1] + (m[3] || '');
      if (!parts.has(k)) parts.set(k, { name: m[1], labels });
      parts.get(k)[m[2]] = num(m[4]);
    }
    for (const p of parts.values()) add(site, p.name, p.labels, 'histogram', p._count || 0, p._sum || 0);
  }
  return { families: [...acc.values()].map(e => e.kind === 'histogram'
    ? { site: e.site, name: e.name, labels: e.labels, kind: e.kind, count: e.count, meanMs: e.count ? r3(1000 * e.sum / e.count) : null }
    : { site: e.site, name: e.name, labels: e.labels, kind: e.kind, value: e.value }).sort((x, y) => (x.site + x.name + x.labels).localeCompare(y.site + y.name + y.labels)),
  otherDynamoFamilies: otherDynamo.size };
}
