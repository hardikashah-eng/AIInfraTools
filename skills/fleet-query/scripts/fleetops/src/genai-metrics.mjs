// OpenTelemetry GenAI metric names as fleetops' shared serving schema: one table between the GenAI semantic-convention
// metrics and the fields of `serving` and `gateway` records, and the importer that reads them (`fleetops data import
// genai`). A serving stack that emits the GenAI names imports with no adapter of its own: llm-d's opt-in Collector
// mapping (llm-d-router config/observability/otel-collector/genai-metrics.yaml, in llm-d v1.1.0), or an engine that
// reports gen_ai.server.*.
//
// Pinned to semantic-conventions-genai v0.1.0, the first standalone release (GenAI conventions moved out of
// open-telemetry/semantic-conventions after v1.41.0), as on main on 2026-12-21; the same source scripts/check-formats.mjs
// reads (model/gen-ai/registry.yaml on main) and gpu-health/src/metric-renames.mjs cites. Stability: development.
// Every name below links to where it was read (SOURCES); a name that turns out wrong is one line to correct.
//
// Formats read:
//   Prometheus text  a scrape of the Collector's prometheus exporter or of an engine: dots become underscores, the unit
//                    becomes a suffix (s → _seconds; {token} is dropped), counters get _total, histograms
//                    _bucket/_sum/_count. Prometheus 3's UTF-8 names ({"gen_ai.server.time_to_first_token", le="1"}) and
//                    names with dots kept are read too. Two scrapes (--before) give the counters' difference.
//   OTLP/JSON        an ExportMetricsServiceRequest (the Collector's file exporter, or a capture of /v1/metrics), one
//                    document or JSON lines: histograms, sums and gauges, cumulative or delta. A cumulative series seen
//                    at two times is read as the difference; seen once, as everything since its start time.
import { createRequire } from 'node:module';
const Cal = createRequire(import.meta.url)('../../fleetscope/src/calibrate.js');

export const SEMCONV = {
  name: 'OpenTelemetry GenAI semantic conventions', repo: 'open-telemetry/semantic-conventions-genai', version: 'v0.1.0',
  read: '2026-12-21 (main)', stability: 'development', legacy: 'open-telemetry/semantic-conventions v1.41.0 and earlier',
};

export const SOURCES = {
  semconv: 'https://github.com/open-telemetry/semantic-conventions-genai/blob/main/model/gen-ai/metrics.yaml',
  clientInference: 'https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/client-inference.md#metrics',
  serverInference: 'https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/server-inference.md',
  changelog: 'https://github.com/open-telemetry/semantic-conventions-genai/blob/main/CHANGELOG.md',
  prometheus: 'https://opentelemetry.io/docs/specs/otel/compatibility/prometheus_and_openmetrics/',
  llmd: 'https://github.com/llm-d/llm-d-router/blob/main/docs/metrics.md#opentelemetry-genai-metrics',
  llmdConfig: 'https://github.com/llm-d/llm-d-router/blob/main/config/observability/otel-collector/genai-metrics.yaml',
  llmdPr: 'https://github.com/llm-d/llm-d-router/pull/4388',
  vllm: '../tests/fixtures/real/vllm/metric-names.txt',
  dynamo: 'https://docs.nvidia.com/dynamo/dev/reference/observability/metrics-catalog',
};

// The table. role: what the importer reads the metric as
//   ttft, tpot, e2e        latency histograms (s): quantiles over the window; e2e (else ttft) counts the requests
//   in, out                tokens per request (histogram, {token}): sum / count is the mean
//   usageIn, usageOut,     token totals (counter, {token}): total / requests is the mean; cached / input is the
//   usageCached            prefix-cache share
//   tokensByType           the legacy histogram split by gen_ai.token.type (input → in, output → out)
// layer: server (the engine's own view) or client (a caller's view: llm-d's router reports as a client of the model
// server, flow-control queueing and scheduling included). Latencies and the request count come from one layer.
// vllm: the vLLM name that carries the same quantity (what `data import vllm` reads), for comparison.
// llmd: the llm-d router (EPP) metric its Collector mapping copies to this name.
// aliases: other engines' names for the same quantity, read the same way (not GenAI names).
const S = 'semconv', L = 'llmd';
export const METRICS = [
  { name: 'gen_ai.server.time_to_first_token', layer: 'server', instrument: 'histogram', unit: 's', role: 'ttft', fields: ['ttftP50', 'ttftP99'],
    vllm: 'vllm:time_to_first_token_seconds', aliases: ['dynamo_frontend_time_to_first_token_seconds'], sources: [S, 'serverInference', 'dynamo'],
    note: 'Successful responses; includes queue time and prefill.' },
  { name: 'gen_ai.server.time_per_output_token', layer: 'server', instrument: 'histogram', unit: 's', role: 'tpot', fields: ['tpotP50', 'tpotP99'],
    vllm: 'vllm:request_time_per_output_token_seconds', aliases: ['dynamo_frontend_inter_token_latency_seconds'], sources: [S, 'serverInference', 'dynamo'],
    note: '(duration − TTFT) / output tokens after the first, per request. Dynamo\'s is inter-token latency, per token gap.' },
  { name: 'gen_ai.server.request.duration', layer: 'server', instrument: 'histogram', unit: 's', role: 'e2e', fields: ['rate', 'latencyP50', 'latencyP99'],
    vllm: 'vllm:e2e_request_latency_seconds', aliases: ['dynamo_frontend_request_duration_seconds'], sources: [S, 'serverInference', 'dynamo'],
    note: 'Time to last byte or last output token. Its count over the window is the request rate.' },
  { name: 'gen_ai.client.inference.duration', layer: 'client', instrument: 'histogram', unit: 's', role: 'e2e', fields: ['rate', 'latencyP50', 'latencyP99'],
    llmd: 'llm_d_epp_request_duration_seconds', sources: [S, 'clientInference', L] },
  { name: 'gen_ai.client.inference.time_to_first_chunk', layer: 'client', instrument: 'histogram', unit: 's', role: 'ttft', fields: ['ttftP50', 'ttftP99'],
    llmd: 'llm_d_epp_request_ttft_seconds{streaming="true"}', sources: [S, 'clientInference', L], note: 'Streaming responses only.' },
  { name: 'gen_ai.client.inference.time_per_output_chunk', layer: 'client', instrument: 'histogram', unit: 's', role: 'tpot', fields: ['tpotP50', 'tpotP99'],
    llmd: 'llm_d_epp_request_streaming_itl_seconds', sources: [S, 'clientInference', L],
    note: 'Per chunk, not per token: a chunk can carry several tokens, so it reads high against a per-token TPOT.' },
  { name: 'gen_ai.client.inference.operation.input_tokens', layer: 'client', instrument: 'histogram', unit: '{token}', role: 'in', fields: ['islMean'],
    llmd: 'llm_d_epp_request_input_tokens', aliases: ['dynamo_frontend_input_sequence_tokens'], sources: [S, 'clientInference', L, 'dynamo'] },
  { name: 'gen_ai.client.inference.operation.output_tokens', layer: 'client', instrument: 'histogram', unit: '{token}', role: 'out', fields: ['oslMean'],
    llmd: 'llm_d_epp_request_output_tokens', aliases: ['dynamo_frontend_output_sequence_tokens'], sources: [S, 'clientInference', L, 'dynamo'] },
  { name: 'gen_ai.client.inference.usage.input_tokens', layer: 'client', instrument: 'counter', unit: '{token}', role: 'usageIn', fields: ['islMean', 'cachedShare'],
    vllm: 'vllm:prompt_tokens_total', llmd: 'sum of llm_d_epp_request_input_tokens', sources: [S, 'clientInference', L], note: 'Cached tokens included.' },
  { name: 'gen_ai.client.inference.usage.output_tokens', layer: 'client', instrument: 'counter', unit: '{token}', role: 'usageOut', fields: ['oslMean'],
    vllm: 'vllm:generation_tokens_total', llmd: 'sum of llm_d_epp_request_output_tokens', sources: [S, 'clientInference', L] },
  { name: 'gen_ai.client.inference.usage.cache_read.input_tokens', layer: 'client', instrument: 'counter', unit: '{token}', role: 'usageCached', fields: ['cachedShare'],
    vllm: 'vllm:prompt_tokens_cached_total', llmd: 'sum of llm_d_epp_request_cached_tokens', sources: [S, 'clientInference', L] },
  // semantic-conventions v1.41.0 and earlier (replaced in semantic-conventions-genai v0.1.0, PRs #374 and #521)
  { name: 'gen_ai.client.token.usage', layer: 'client', instrument: 'histogram', unit: '{token}', role: 'tokensByType', fields: ['islMean', 'oslMean'], legacy: true,
    sources: ['changelog'], note: 'Split by gen_ai.token.type (input, output). Replaced by gen_ai.client.inference.operation.*_tokens.' },
  { name: 'gen_ai.client.operation.duration', layer: 'client', instrument: 'histogram', unit: 's', role: 'e2e', fields: ['rate', 'latencyP50', 'latencyP99'], legacy: true,
    sources: ['changelog'], note: 'Covered inference until v0.1.0 moved it to gen_ai.client.inference.duration.' },
];

// Serving fields the GenAI conventions name nothing for (the KV cache, the engine's queue): read from the engine's
// own gauges when the same scrape carries them, as `data import vllm` reads them. (A proposal for serving-engine
// conventions is open: semantic-conventions-genai issue #611.)
export const ENGINE_GAUGES = [
  { field: 'running', names: ['vllm:num_requests_running'], source: 'vllm' },
  { field: 'kvUsage', names: ['vllm:gpu_cache_usage_perc', 'vllm:kv_cache_usage_perc'], source: 'vllm' },
  { field: 'queued', names: ['dynamo_frontend_queued_requests'], source: 'dynamo' },
];

// ---------- names ----------
const under = n => String(n).replace(/\./g, '_');
const stripUnit = b => b.replace(/_total$/, '').replace(/_seconds$/, '');
const INDEX = new Map();
for (const m of METRICS) for (const n of [m.name, ...(m.aliases || [])]) INDEX.set(stripUnit(under(n)), m);
const GAUGE_INDEX = new Map(ENGINE_GAUGES.flatMap(g => g.names.map(n => [under(n), g.field])));

// A metric name as any exporter spells it → { metric, part } (part: bucket | sum | count of a histogram, or value), or null.
export function match(name) {
  const n = under(name);
  for (const [suffix, part] of [['_bucket', 'bucket'], ['_sum', 'sum'], ['_count', 'count'], ['', 'value']]) {
    if (suffix && !n.endsWith(suffix)) continue;
    const m = INDEX.get(stripUnit(suffix ? n.slice(0, -suffix.length) : n));
    if (m && (part === 'value') === (m.instrument !== 'histogram')) return { metric: m, part };
  }
  return null;
}

// The Prometheus names an OTLP metric gets by default (the OTel compatibility spec): histogram series, or the counter.
export function promNames(m) {
  const base = under(m.name) + (m.unit === 's' && !/_seconds$/.test(under(m.name)) ? '_seconds' : '');
  return m.instrument === 'histogram' ? ['_bucket', '_sum', '_count'].map(s => base + s) : [m.instrument === 'counter' && !/_total$/.test(base) ? `${base}_total` : base];
}

// field → the GenAI names that fill it (current names first), for `fleetops query schema` and the docs
export function fieldNames() {
  const out = {};
  for (const m of METRICS) for (const f of m.fields) (out[f] = out[f] || []).push(m.legacy ? `${m.name} (legacy)` : m.name);
  return out;
}

// ---------- reading ----------
// Prometheus text → samples { name, labels, value } with dots in metric and label names turned to underscores.
export function promSamples(text) {
  const keys = s => s.replace(/"([^"=]+)"\s*=/g, (_, k) => `${under(k)}=`);
  const lines = String(text).split(/\r?\n/).map(l => {
    if (/^\s*#/.test(l)) return l;
    const u = l.match(/^\s*\{\s*"([^"]+)"\s*,?\s*(.*)$/); // Prometheus 3 UTF-8: {"gen_ai.x", le="1"} 3
    if (u) return `${under(u[1])}{${keys(u[2])}`;
    const m = l.match(/^(\s*)([a-zA-Z_:][\w:.]*)(.*)$/);
    return m ? m[1] + under(m[2]) + keys(m[3]) : l;
  });
  return Cal.parseProm(lines.join('\n')).map(s => ({ name: s.name, labels: s.labels, value: s.value }));
}

const otlpAttrs = list => Object.fromEntries((list || []).map(a => [under(a.key), a.value && (a.value.stringValue ?? a.value.intValue ?? a.value.doubleValue ?? a.value.boolValue)]));
const sec = v => (v == null ? null : Number(BigInt(String(v)) / 1000000n) / 1000);
const isDelta = a => a === 1 || a === 'AGGREGATION_TEMPORALITY_DELTA';

// OTLP/JSON (one ExportMetricsServiceRequest, or JSON lines of them) → { cur, prev, windowS, t }: samples as the
// Prometheus reader gives them. A cumulative series seen at several times: prev is its first point, cur its last;
// seen once: everything since its start time. Delta points add up.
export function otlpSamples(text) {
  const docs = String(text).trim().startsWith('{') && !/\}\s*\r?\n\s*\{/.test(String(text)) ? [JSON.parse(text)] : String(text).split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l));
  const points = new Map(); // series key → [{ t, start, delta, samples }]
  for (const d of docs) for (const rm of d.resourceMetrics || []) {
    const res = otlpAttrs((rm.resource || {}).attributes);
    for (const sm of rm.scopeMetrics || []) for (const m of sm.metrics || []) {
      const name = under(m.name), h = m.histogram, data = h || m.sum || m.gauge;
      if (!data) continue;
      for (const p of data.dataPoints || []) {
        const labels = Object.assign({}, res, otlpAttrs(p.attributes)), key = JSON.stringify([name, labels]);
        const samples = [];
        if (h) {
          const bounds = p.explicitBounds || [], counts = (p.bucketCounts || []).map(Number);
          let c = 0;
          bounds.forEach((le, i) => { c += counts[i] || 0; samples.push({ name: `${name}_bucket`, labels: Object.assign({ le: String(le) }, labels), value: c }); });
          samples.push({ name: `${name}_bucket`, labels: Object.assign({ le: '+Inf' }, labels), value: Number(p.count) });
          samples.push({ name: `${name}_count`, labels, value: Number(p.count) }, { name: `${name}_sum`, labels, value: Number(p.sum || 0) });
        } else samples.push({ name, labels, value: p.asDouble ?? (p.asInt != null ? Number(p.asInt) : NaN) });
        if (!points.has(key)) points.set(key, []);
        points.get(key).push({ t: sec(p.timeUnixNano), start: sec(p.startTimeUnixNano), delta: !m.gauge && isDelta(data.aggregationTemporality), gauge: !!m.gauge, samples });
      }
    }
  }
  const cur = [], prev = [];
  let t0 = Infinity, t1 = -Infinity;
  for (const ps of points.values()) {
    ps.sort((a, b) => a.t - b.t);
    const last = ps[ps.length - 1];
    t1 = Math.max(t1, last.t);
    if (last.gauge) { cur.push(...last.samples); continue; }
    if (last.delta) {
      t0 = Math.min(t0, ps[0].start ?? ps[0].t);
      const sum = new Map();
      for (const p of ps) for (const s of p.samples) { const k = JSON.stringify([s.name, s.labels]); sum.set(k, Object.assign({}, s, { value: ((sum.get(k) || {}).value || 0) + s.value })); }
      cur.push(...sum.values());
      continue;
    }
    cur.push(...last.samples);
    if (ps.length > 1) { prev.push(...ps[0].samples); t0 = Math.min(t0, ps[0].t); } else t0 = Math.min(t0, last.start ?? last.t);
  }
  return { cur, prev, t: Number.isFinite(t1) ? Math.round(t1) : null, windowS: Number.isFinite(t0) && Number.isFinite(t1) && t1 > t0 ? t1 - t0 : null };
}

// samples → Map model → { metrics: Map name → { buckets: Map le → n, sum, count, value, byType }, gauges: { field: v }, labels }
const modelOf = L => L.gen_ai_request_model || L.gen_ai_response_model || L.model_name || L.model || '';
function snapshot(samples) {
  const by = new Map();
  const at = model => { if (!by.has(model)) by.set(model, { metrics: new Map(), gauges: {}, labels: {} }); return by.get(model); };
  for (const s of samples) {
    const L = s.labels || {}, g = GAUGE_INDEX.get(under(s.name));
    if (g) { const x = at(modelOf(L)); x.gauges[under(s.name)] = (x.gauges[under(s.name)] || 0) + s.value; continue; }
    const hit = match(s.name);
    if (!hit || !Number.isFinite(s.value) && s.value !== Infinity) continue;
    const x = at(modelOf(L)), m = hit.metric;
    for (const k of ['gen_ai_provider_name', 'service_name', 'job']) if (L[k] && !x.labels[k]) x.labels[k] = L[k];
    if (!/^gen_ai_/.test(under(s.name)) && !x.labels.alias) x.labels.alias = under(s.name).split('_')[0]; // read through an engine's own name (dynamo_…)
    // the legacy histogram carries input and output in one name: keep them apart
    const name = m.role === 'tokensByType' ? `${m.name}|${L.gen_ai_token_type || ''}` : m.name;
    if (!x.metrics.has(name)) x.metrics.set(name, { metric: m, buckets: new Map(), sum: 0, count: 0, value: 0, hasCount: false });
    const e = x.metrics.get(name);
    if (hit.part === 'bucket') { const le = L.le === '+Inf' ? Infinity : +L.le; e.buckets.set(le, (e.buckets.get(le) || 0) + s.value); }
    else if (hit.part === 'sum') e.sum += s.value;
    else if (hit.part === 'count') { e.count += s.value; e.hasCount = true; }
    else e.value += s.value;
  }
  return by;
}
const minus = (a, b) => {
  if (!b) return a;
  const buckets = new Map([...a.buckets].map(([le, n]) => [le, n - (b.buckets.get(le) || 0)]));
  return Object.assign({}, a, { buckets, sum: a.sum - b.sum, count: a.count - b.count, value: a.value - b.value });
};

// One model's window: the serving fields. layer: 'server' | 'client' | undefined (server when the scrape has it).
function fieldsOf(cur, prev, { windowS, layer }) {
  const d = new Map([...cur.metrics].map(([k, e]) => [k, minus(e, prev && prev.metrics.get(k))]));
  const has = (role, ly) => [...d.values()].find(e => e.metric.role === role && (!ly || e.metric.layer === ly) && !e.metric.legacy) || [...d.values()].find(e => e.metric.role === role && (!ly || e.metric.layer === ly));
  const lay = layer || (['e2e', 'ttft', 'tpot'].some(r => has(r, 'server')) ? 'server' : 'client');
  const total = e => (e.hasCount ? e.count : e.buckets.has(Infinity) ? e.buckets.get(Infinity) : Math.max(0, ...e.buckets.values()));
  const qs = e => { if (!e || !e.buckets.size) return {}; const h = Cal.histQuantiles([...e.buckets].map(([le, count]) => ({ le, count })), [0.5, 0.9, 0.99]); return h.count > 0 ? h.q : {}; };
  const e2e = has('e2e', lay), ttft = has('ttft', lay), tpot = has('tpot', lay);
  const requests = e2e ? total(e2e) : ttft ? total(ttft) : 0;
  const tq = qs(ttft), pq = qs(tpot), lq = qs(e2e);
  const byType = type => [...d.entries()].find(([k, e]) => e.metric.role === 'tokensByType' && k.endsWith(`|${type}`));
  const mean = (usage, hist, type) => {
    const u = has(usage); if (u && requests) return u.value / requests;
    const h = has(hist) || (byType(type) || [])[1];
    return h && total(h) ? h.sum / total(h) : undefined;
  };
  const uIn = has('usageIn'), uCached = has('usageCached');
  const g = cur.gauges, gauge = f => { const names = ENGINE_GAUGES.filter(x => x.field === f).flatMap(x => x.names.map(under)); return names.some(n => n in g) ? names.map(n => g[n] || 0).find(v => v) || 0 : undefined; };
  return {
    layer: lay, requests, windowS, rate: requests / windowS,
    islMean: mean('usageIn', 'in', 'input'), oslMean: mean('usageOut', 'out', 'output'),
    ttftP50: tq[0.5], ttftP99: tq[0.99], tpotP50: pq[0.5], tpotP99: pq[0.99], latencyP50: lq[0.5], latencyP99: lq[0.99],
    kvUsage: gauge('kvUsage'), running: gauge('running'), queued: gauge('queued'),
    cachedShare: uCached && uIn && uIn.value > 0 ? uCached.value / uIn.value : undefined,
    stack: cur.labels.service_name || cur.labels.job || cur.labels.gen_ai_provider_name || cur.labels.alias,
  };
}

// The importer: GenAI-named metrics → serving records (or gateway records with kind: 'gateway'), one per model.
//   text      Prometheus text or OTLP/JSON
//   before    an earlier scrape of the same target (Prometheus text or OTLP/JSON), for the counters' difference
//   windowS   the window the counters cover (default: the OTLP export's own times, else 3600 s, as `data import vllm`)
//   t         when the window ends (default: the OTLP export's own time, else fallbackT: the file's mtime on import)
//   stack     names the serving stack in `source` (default: service.name or the job label, else gen_ai.provider.name)
//   layer     server | client (default: server when the scrape has gen_ai.server.*)
export function genaiRecords(text, { before, windowS, t, fallbackT, pool, model, gpu, site, region, infrastructureRegion, serviceType, stack, layer, kind = 'serving', gateway } = {}) {
  if (layer && !['server', 'client'].includes(layer)) throw new Error('--layer server | client');
  if (!['serving', 'gateway'].includes(kind)) throw new Error('--kind serving | gateway');
  const otlp = String(text).trimStart().startsWith('{');
  let cur, prev = null, win = windowS, at = t;
  if (otlp) {
    const o = otlpSamples(text), b = before && String(before).trimStart().startsWith('{') ? otlpSamples(before) : null;
    cur = snapshot(o.cur);
    if (before) prev = snapshot(b ? b.cur : promSamples(before));
    else if (o.prev.length) prev = snapshot(o.prev);
    if (!win) win = !before ? o.windowS : b && o.t > b.t ? o.t - b.t : null; // two exports: the time between them
    if (at == null) at = o.t;
  } else {
    cur = snapshot(promSamples(text));
    if (before) prev = snapshot(String(before).trimStart().startsWith('{') ? otlpSamples(before).cur : promSamples(before));
  }
  win = win || 3600;
  const models = [...cur.keys()].filter(m => cur.get(m).metrics.size && (!model || !m || m === model));
  if (!models.length) throw new Error(`no OpenTelemetry GenAI serving metrics found${model ? ` for model ${model}` : ''} (gen_ai.server.*, gen_ai.client.inference.*; see fleetops/docs/GENAI-METRICS.md)`);
  return models.map(m => {
    const f = fieldsOf(cur.get(m), prev && prev.get(m), { windowS: win, layer });
    const name = stack || f.stack || 'genai';
    const base = { t: at ?? fallbackT ?? Math.floor(Date.now() / 1000), ...(site ? { site } : {}), ...(region ? { region } : {}), ...(infrastructureRegion ? { infrastructureRegion } : {}), ...(serviceType ? { serviceType } : {}) };
    const rec = kind === 'gateway'
      ? Object.assign(base, { gateway: gateway || name, model: m || model || 'all', windowS: f.windowS, rate: f.rate, requests: f.requests, islMean: f.islMean, oslMean: f.oslMean, ttftP50: f.ttftP50, ttftP99: f.ttftP99, latencyP50: f.latencyP50, latencyP99: f.latencyP99, cachedShare: f.cachedShare })
      : Object.assign(base, { pool: pool || m || 'default', model: model || m || undefined, gpu, windowS: f.windowS, rate: f.rate, islMean: f.islMean, oslMean: f.oslMean,
        ttftP50: f.ttftP50, ttftP99: f.ttftP99, tpotP50: f.tpotP50, tpotP99: f.tpotP99, kvUsage: f.kvUsage, running: f.running, queued: f.queued, cachedShare: f.cachedShare });
    rec.source = `genai-${f.layer}:${name}`;
    for (const k of Object.keys(rec)) if (rec[k] === undefined || (typeof rec[k] === 'number' && !Number.isFinite(rec[k]))) delete rec[k];
    return rec;
  });
}

// The requests counted in a scrape (the e2e histograms' counts, else TTFT's), to tell an engine restart in a stream.
export function requestsIn(text) {
  let n = 0;
  for (const x of snapshot(promSamples(text)).values()) for (const e of x.metrics.values()) if (e.metric.role === 'e2e') n += e.hasCount ? e.count : e.buckets.get(Infinity) || 0;
  return n;
}
