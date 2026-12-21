// OpenTelemetry GenAI metric names as the shared serving schema (src/genai-metrics.mjs, `fleetops data import genai`).
// Every fixture is SYNTHETIC (tests/fixtures/genai/, made-up numbers): vLLM v1 names, the same numbers under GenAI
// names, and an OTLP/JSON export in the shape llm-d-router's GenAI Collector mapping writes. Nothing here was checked
// against a live llm-d or Dynamo deployment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as G from '../src/genai-metrics.mjs';
import * as Live from '../src/adapters/live.mjs';
import { seriesToServing } from '../src/stream-serving.mjs';
import { sniff } from '../src/bundle.mjs';
import { validate } from '../src/schema.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = path.join(HERE, 'fixtures', 'genai'), CLI = path.join(HERE, '..', 'tools', 'fleetops.mjs');
const rd = n => fs.readFileSync(path.join(FX, n), 'utf8');
const plain = r => JSON.parse(JSON.stringify(r)); // as stored: undefined fields dropped
const OPTS = { windowS: 300, t: 1765000300, pool: 'chat', model: 'llama31-8b' };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'genai-'));
const cli = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });

test('names: every exposition form of a GenAI metric resolves to one table entry', () => {
  const ttft = 'gen_ai.server.time_to_first_token';
  for (const n of ['gen_ai_server_time_to_first_token_seconds_bucket', 'gen_ai_server_time_to_first_token_bucket', 'gen_ai.server.time_to_first_token_bucket', 'gen_ai.server.time_to_first_token_seconds_bucket']) {
    const m = G.match(n); assert.equal(m.metric.name, ttft, n); assert.equal(m.part, 'bucket');
  }
  assert.equal(G.match('gen_ai_server_time_to_first_token_seconds_count').part, 'count');
  assert.equal(G.match('gen_ai_server_time_to_first_token_seconds_sum').part, 'sum');
  assert.equal(G.match('gen_ai_client_inference_usage_input_tokens_total').metric.name, 'gen_ai.client.inference.usage.input_tokens');
  assert.equal(G.match('gen_ai.client.inference.usage.cache_read.input_tokens').part, 'value');
  assert.equal(G.match('dynamo_frontend_time_to_first_token_seconds_bucket').metric.name, ttft, 'an engine alias reads as the GenAI name');
  assert.equal(G.match('gen_ai_server_time_to_first_token_seconds'), null, 'a histogram has no bare value series');
  assert.equal(G.match('gen_ai_client_inference_usage_input_tokens_bucket'), null, 'a counter has no buckets');
  assert.equal(G.match('vllm:time_to_first_token_seconds_bucket'), null, 'vLLM names stay with data import vllm');
  // the Prometheus names the OTel compatibility rules give, back through match()
  for (const m of G.METRICS) for (const n of G.promNames(m)) assert.equal(G.match(n).metric, m, n);
  assert.deepEqual(G.promNames(G.METRICS.find(m => m.name === 'gen_ai.client.inference.usage.output_tokens')), ['gen_ai_client_inference_usage_output_tokens_total']);
});

test('the table: every entry has a source, a role and the serving or gateway fields it fills', () => {
  const roles = new Set(['ttft', 'tpot', 'e2e', 'in', 'out', 'usageIn', 'usageOut', 'usageCached', 'tokensByType']);
  for (const m of G.METRICS) {
    assert.ok(roles.has(m.role), m.name); assert.ok(m.fields.length, m.name); assert.ok(['server', 'client'].includes(m.layer), m.name);
    assert.ok(m.sources.length && m.sources.every(s => /^https:\/\//.test(G.SOURCES[s])), `${m.name}: sources`);
    assert.match(m.name, /^gen_ai\./);
  }
  const f = G.fieldNames();
  for (const k of ['rate', 'islMean', 'oslMean', 'ttftP50', 'ttftP99', 'tpotP50', 'tpotP99', 'cachedShare', 'latencyP99']) assert.ok(f[k] && f[k].length, k);
  assert.equal(f.ttftP99[0], 'gen_ai.server.time_to_first_token');
  assert.ok(f.islMean.includes('gen_ai.client.token.usage (legacy)'));
  assert.equal(G.SEMCONV.version, 'v0.1.0');
});

test('a vLLM-named scrape and the same numbers under GenAI names give equal serving records', () => {
  const v = plain(Live.vllmSnapshot(rd('vllm-after.prom'), { before: rd('vllm-before.prom'), ...OPTS }));
  const [g] = plain(G.genaiRecords(rd('genai-server-after.prom'), { before: rd('genai-server-before.prom'), ...OPTS }));
  assert.equal(v.source, 'vllm-metrics'); assert.equal(g.source, 'genai-server:vllm', 'source names the layer and the stack (gen_ai.provider.name)');
  delete v.source; delete g.source;
  assert.deepEqual(g, v);
  assert.equal(g.rate, 4); assert.equal(g.islMean, 2000); assert.equal(g.oslMean, 200); assert.equal(g.cachedShare, 0.6);
  assert.deepEqual(validate('serving', g), []);
  // without the engine's own gauges (the conventions name no KV-cache or running-requests metric) those fields are absent
  const strip = s => s.split('\n').filter(l => !l.startsWith('vllm:')).join('\n');
  const [h] = plain(G.genaiRecords(strip(rd('genai-server-after.prom')), { before: strip(rd('genai-server-before.prom')), ...OPTS }));
  assert.equal(h.running, undefined); assert.equal(h.kvUsage, undefined);
  delete h.source; delete v.running; delete v.kvUsage;
  assert.deepEqual(h, v);
});

test('Prometheus 3 UTF-8 names and dotted names read the same as the underscored exposition', () => {
  const utf8 = s => s.split('\n').map(l => {
    const m = l.match(/^(gen_ai_[a-z_]+)\{(.*)\} (\S+)$/);
    if (!m) return l;
    const dotted = m[1].replace(/^gen_ai_server_(time_to_first_token|time_per_output_token|request_duration)/, (_, x) => `gen_ai.server.${x.replace('request_duration', 'request.duration')}`)
      .replace(/^gen_ai_client_inference_usage_/, 'gen_ai.client.inference.usage.').replace('cache_read_input', 'cache_read.input');
    return `{"${dotted}", ${m[2].replace(/gen_ai_(request_model|provider_name|operation_name|token_modality)/g, (_, k) => `"gen_ai.${k.replace('_', '.')}"`)}} ${m[3]}`;
  }).join('\n');
  const a = utf8(rd('genai-server-after.prom'));
  assert.match(a, /^\{"gen_ai\.server\.time_to_first_token_seconds_bucket", "gen_ai\.request\.model"="llama31-8b"/m);
  const [u] = G.genaiRecords(a, { before: utf8(rd('genai-server-before.prom')), ...OPTS });
  const [p] = G.genaiRecords(rd('genai-server-after.prom'), { before: rd('genai-server-before.prom'), ...OPTS });
  assert.deepEqual(u, p);
  // classic exposition with dots left in the metric name
  const dots = rd('genai-server-after.prom').replace(/^gen_ai_server_time_to_first_token_seconds/gm, 'gen_ai.server.time_to_first_token_seconds');
  assert.deepEqual(G.genaiRecords(dots, { before: rd('genai-server-before.prom'), ...OPTS })[0].ttftP99, p.ttftP99);
});

test('OTLP/JSON from llm-d\'s GenAI Collector mapping: client-layer records per model, the window from the export times', () => {
  const recs = G.genaiRecords(rd('llmd-epp-genai.otlp.jsonl'));
  assert.equal(recs.length, 2);
  const [big, small] = recs;
  assert.equal(big.model, 'llama31-70b'); assert.equal(big.pool, 'llama31-70b'); assert.equal(big.windowS, 300); assert.equal(big.t, 1765000300);
  assert.equal(big.rate, 2); assert.equal(big.islMean, 3000); assert.equal(big.oslMean, 300); assert.equal(big.cachedShare, 0.5);
  assert.equal(small.rate, 1); assert.equal(small.islMean, 500);
  assert.equal(big.source, 'genai-client:llm-d-router', 'service.name of the Collector\'s scrape job');
  assert.ok(big.ttftP50 > 0 && big.ttftP99 >= big.ttftP50 && big.tpotP99 >= big.tpotP50);
  for (const r of recs) assert.deepEqual(validate('serving', r), []);
  // one export alone: everything since the series' start time (one day before)
  const [first] = G.genaiRecords(rd('llmd-epp-genai.otlp.jsonl').split('\n')[0], { model: 'llama31-70b', stack: 'llm-d' });
  assert.equal(first.windowS, 86400); assert.equal(first.rate, 5000 / 86400); assert.equal(first.source, 'genai-client:llm-d');
  // --model keeps one; --kind gateway writes gateway records with end-to-end latency
  assert.equal(G.genaiRecords(rd('llmd-epp-genai.otlp.jsonl'), { model: 'qwen3-8b' }).length, 1);
  const gw = G.genaiRecords(rd('llmd-epp-genai.otlp.jsonl'), { kind: 'gateway', gateway: 'epp-chat' });
  assert.equal(gw[0].gateway, 'epp-chat'); assert.equal(gw[0].requests, 600); assert.ok(gw[0].latencyP99 > gw[0].latencyP50);
  for (const r of gw) assert.deepEqual(validate('gateway', r), []);
  // the two exports as separate files (--before): the window is the time between them
  const [l1, l2] = rd('llmd-epp-genai.otlp.jsonl').split('\n');
  const [b] = G.genaiRecords(l2, { before: l1, model: 'llama31-70b' });
  assert.equal(b.windowS, 300); assert.equal(b.rate, 2); assert.equal(b.islMean, 3000);
});

test('OTLP delta temporality: points add up over the export', () => {
  const pt = (start, end, n) => ({ attributes: [{ key: 'gen_ai.request.model', value: { stringValue: 'm' } }], startTimeUnixNano: String(BigInt(start) * 1000000000n), timeUnixNano: String(BigInt(end) * 1000000000n), count: String(n), sum: n * 0.2, explicitBounds: [0.1, 0.5], bucketCounts: [String(n / 2), String(n / 2), '0'] });
  const doc = { resourceMetrics: [{ resource: { attributes: [] }, scopeMetrics: [{ metrics: [
    { name: 'gen_ai.server.request.duration', unit: 's', histogram: { aggregationTemporality: 1, dataPoints: [pt(1000, 1060, 120), pt(1060, 1120, 240)] } },
    { name: 'gen_ai.client.inference.usage.input_tokens', unit: '{token}', sum: { aggregationTemporality: 'AGGREGATION_TEMPORALITY_DELTA', isMonotonic: true, dataPoints: [{ attributes: [{ key: 'gen_ai.request.model', value: { stringValue: 'm' } }], startTimeUnixNano: '1000000000000', timeUnixNano: '1120000000000', asInt: '360000' }] } },
    { name: 'vllm:num_requests_running', gauge: { dataPoints: [{ attributes: [{ key: 'model_name', value: { stringValue: 'm' } }], timeUnixNano: '1120000000000', asDouble: 7 }] } },
  ] }] }] };
  const [r] = G.genaiRecords(JSON.stringify(doc));
  assert.equal(r.windowS, 120); assert.equal(r.rate, 3); assert.equal(r.islMean, 1000); assert.equal(r.running, 7); assert.equal(r.source, 'genai-server:genai');
  assert.ok(r.latencyP50 === undefined, 'serving records carry no end-to-end latency field');
});

test('layers: server names win by default; --layer client reads the caller\'s view; legacy names still read', () => {
  const lab = 'gen_ai_request_model="m"', h = (n, k, mean) => [`${n}_bucket{${lab},le="0.1"} ${k / 2}`, `${n}_bucket{${lab},le="1"} ${k}`, `${n}_bucket{${lab},le="+Inf"} ${k}`, `${n}_sum{${lab}} ${k * mean}`, `${n}_count{${lab}} ${k}`];
  const text = [...h('gen_ai_server_request_duration_seconds', 600, 0.5), ...h('gen_ai_client_inference_duration_seconds', 900, 0.6),
    ...h('gen_ai_server_time_to_first_token_seconds', 600, 0.05)].join('\n');
  assert.equal(G.genaiRecords(text, { windowS: 300 })[0].rate, 2);
  const c = G.genaiRecords(text, { windowS: 300, layer: 'client' })[0];
  assert.equal(c.rate, 3); assert.equal(c.source, 'genai-client:genai'); assert.equal(c.ttftP99, undefined, 'no client TTFT in the scrape');
  // gen_ai.client.token.usage (semconv ≤ v1.41.0): one histogram split by gen_ai.token.type
  const legacy = [...h('gen_ai_client_operation_duration_seconds', 100, 2),
    `gen_ai_client_token_usage_sum{${lab},gen_ai_token_type="input"} 150000`, `gen_ai_client_token_usage_count{${lab},gen_ai_token_type="input"} 100`,
    `gen_ai_client_token_usage_sum{${lab},gen_ai_token_type="output"} 20000`, `gen_ai_client_token_usage_count{${lab},gen_ai_token_type="output"} 100`].join('\n');
  const l = G.genaiRecords(legacy, { windowS: 100 })[0];
  assert.equal(l.rate, 1); assert.equal(l.islMean, 1500); assert.equal(l.oslMean, 200);
  assert.throws(() => G.genaiRecords(text, { layer: 'edge' }), /--layer/);
  assert.throws(() => G.genaiRecords(text, { kind: 'flow' }), /--kind/);
});

test('Dynamo\'s own frontend names read through the aliases; nothing to read is an error', () => {
  const lab = 'model="llama31-8b"', b = (n, c) => [`${n}_bucket{${lab},le="0.5"} ${c / 2}`, `${n}_bucket{${lab},le="+Inf"} ${c}`, `${n}_sum{${lab}} ${c * 0.4}`, `${n}_count{${lab}} ${c}`];
  const text = ['# SYNTHETIC: made-up numbers under Dynamo metrics-catalog names', ...b('dynamo_frontend_time_to_first_token_seconds', 60), ...b('dynamo_frontend_request_duration_seconds', 60),
    `dynamo_frontend_input_sequence_tokens_sum{${lab}} 60000`, `dynamo_frontend_input_sequence_tokens_count{${lab}} 60`, `dynamo_frontend_queued_requests{${lab}} 3`].join('\n');
  const [r] = G.genaiRecords(text, { windowS: 60 });
  assert.equal(r.source, 'genai-server:dynamo'); assert.equal(r.rate, 1); assert.equal(r.islMean, 1000); assert.equal(r.queued, 3); assert.equal(r.model, 'llama31-8b');
  assert.throws(() => G.genaiRecords('vllm:num_requests_running 3\n'), /no OpenTelemetry GenAI serving metrics/);
  assert.throws(() => G.genaiRecords(rd('genai-server-after.prom'), { model: 'nope' }), /for model nope/);
  assert.equal(G.requestsIn(rd('genai-server-after.prom')), 2200);
});

test('the collector stream: GenAI-named remote_write series become serving records; a vLLM target is read once', () => {
  const at = { instance: '10.0.0.5:9464', job: 'otel-collector', Hostname: 'gpu-7' };
  const series = (file, t, extra) => G.promSamples(rd(file)).map(s => ({ labels: Object.assign({ __name__: s.name }, s.labels, extra), samples: [{ v: s.value, t }] }));
  const genaiOnly = (file, t) => series(file, t, at).filter(s => !s.labels.__name__.startsWith('vllm:'));
  const state = new Map();
  assert.deepEqual(seriesToServing(genaiOnly('genai-server-before.prom', 1765000000), { site: 's1', state }), []);
  assert.deepEqual(seriesToServing(genaiOnly('genai-server-after.prom', 1765000030), { site: 's1', state }), [], 'under 60 s');
  const [r] = seriesToServing(genaiOnly('genai-server-after.prom', 1765000300), { site: 's1', state });
  assert.equal(r.windowS, 300); assert.equal(r.rate, 4); assert.equal(r.site, 's1'); assert.equal(r.node, 'gpu-7'); assert.equal(r.source, 'remote-write:genai-server:otel-collector');
  assert.deepEqual(seriesToServing(genaiOnly('genai-server-before.prom', 1765000700), { site: 's1', state }), [], 'counters went down: a restart opens a new window');
  // a target that sends vllm:* too is read from its vLLM series only
  const both = new Map();
  seriesToServing([...series('vllm-before.prom', 1765000000, at), ...series('genai-server-before.prom', 1765000000, at)], { state: both });
  const out = seriesToServing([...series('vllm-after.prom', 1765000300, at), ...series('genai-server-after.prom', 1765000300, at)], { state: both });
  assert.equal(out.length, 1); assert.equal(out[0].source, 'remote-write:vllm');
});

test('bundles recognize GenAI scrapes and OTLP exports', () => {
  assert.equal(sniff('metrics.prom', rd('genai-server-after.prom').split('\n').filter(l => !l.startsWith('vllm:')).join('\n')), 'genai');
  assert.equal(sniff('metrics.prom', rd('vllm-after.prom')), 'vllm', 'vLLM names keep the vLLM importer');
  assert.equal(sniff('genai.jsonl', rd('llmd-epp-genai.otlp.jsonl')), 'genai');
  assert.equal(sniff('genai.json', `{"resourceMetrics": [{"scopeMetrics": [{"metrics": [{"name": "gen_ai.server.time_to_first_token", ${'"x": 1, '.repeat(9000)}"y": 2`), 'genai', 'cut off at 64 KB');
});

test('CLI: fleetops data import genai (Prometheus with --before, OTLP/JSON), and query schema shows the GenAI names', () => {
  const dir = tmp();
  let r = cli('data', 'import', 'genai', path.join(FX, 'genai-server-after.prom'), '--before', path.join(FX, 'genai-server-before.prom'), '--window', '300', '--pool', 'chat', '--t', '1765000300', '--store', dir, '--json');
  assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(r.stdout).imported.serving.written, 1);
  r = cli('data', 'import', 'genai', path.join(FX, 'llmd-epp-genai.otlp.jsonl'), '--kind', 'gateway', '--store', dir, '--json');
  assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(r.stdout).imported.gateway.written, 2);
  r = cli('data', 'query', 'serving', '--store', dir, '--json');
  const [s] = JSON.parse(r.stdout).records;
  assert.equal(s.pool, 'chat'); assert.equal(s.rate, 4); assert.equal(s.source, 'genai-server:vllm'); assert.equal(s.t, 1765000300);
  r = cli('query', 'schema', '--dataset', 'serving', '--store', dir);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /ttftP99 .*OTel GenAI: gen_ai\.server\.time_to_first_token/);
  r = cli('query', 'schema', '--store', dir, '--json');
  const gw = JSON.parse(r.stdout).schema.datasets.find(d => d.name === 'gateway');
  assert.ok(gw.fields.latencyP99.genai.includes('gen_ai.client.inference.duration'));
  r = cli('data', 'import', 'genai', path.join(FX, 'vllm-after.prom'), '--store', dir);
  assert.notEqual(r.status, 0); assert.match(r.stderr, /no OpenTelemetry GenAI serving metrics/);
});
