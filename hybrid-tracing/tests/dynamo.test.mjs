import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { FIELDS, METRICS, PHASES, SCHEMA, attribute, joinDynamo, readMetrics, readRequestTrace, rowSegments } from '../src/dynamo.mjs';
import { readRequests } from '../src/skew.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const EX = f => path.join(DIR, '..', 'examples', f);
const CLI = path.join(DIR, '..', 'tools', 'hybrid.mjs');
const run = (...args) => spawnSync(process.execPath, [CLI, 'dynamo', ...args], { encoding: 'utf8' });
const otlp = () => [...readRequests(fs.readFileSync(EX('dynamo-synthetic-otlp.json'), 'utf8')), ...readRequests(fs.readFileSync(EX('dynamo-synthetic-other-sites.json'), 'utf8'))];
const rows = () => readRequestTrace(fs.readFileSync(EX('dynamo-synthetic-request-trace.jsonl'))).rows;
const known = () => JSON.parse(fs.readFileSync(EX('dynamo-synthetic-known-offsets.json'), 'utf8'));

// small OTLP builders for edge cases
const S = v => ({ stringValue: v });
const attr = o => Object.entries(o).map(([key, value]) => ({ key, value: typeof value === 'object' ? value : typeof value === 'number' ? { doubleValue: value } : S(value) }));
const sp = (traceId, spanId, parentSpanId, name, start, end, a = {}, kind = 'SPAN_KIND_INTERNAL') =>
  ({ traceId, spanId, parentSpanId, name, kind, startTimeUnixNano: String(BigInt(start) * 1000000n), endTimeUnixNano: String(BigInt(end) * 1000000n), attributes: attr(a) });
const env = (service, host, site, spans, extra = {}) => ({ resourceSpans: [{ resource: { attributes: attr({ 'service.name': service, 'host.name': host, site, ...extra }) }, scopeSpans: [{ spans }] }] });

test('request trace rows: every documented field, gzip segments, and the rows it skips', () => {
  const text = fs.readFileSync(EX('dynamo-synthetic-request-trace.jsonl'));
  const { rows: r, counts } = readRequestTrace(text);
  assert.equal(r.length, 4);
  assert.deepEqual(counts.otherEvents, { router_selection: 1 });
  const a = r.find(x => x.xRequestId === 'req-a1');
  assert.equal(a.requestId, '6f1c2a3e-0000-4000-8000-00000000000a');
  assert.deepEqual([a.queueMs, a.prefillMs, a.ttftMs, a.totalMs, a.kvTransferMs, a.kvHitRate, a.cachedTokens], [4.2, 84.8, 89, 508, 6.1, 0.66, 2048]);
  assert.deepEqual([a.prefillWorker, a.decodeWorker, a.finishReason], ['7', '9', 'stop']);
  // jsonl_gz: one gzip member per flush, concatenated; and a JSON array; and records already parsed
  const lines = String(text).trim().split('\n');
  const gz = Buffer.concat([zlib.gzipSync(lines.slice(0, 2).join('\n') + '\n'), zlib.gzipSync(lines.slice(2).join('\n') + '\n')]);
  assert.deepEqual(readRequestTrace(gz).rows, r);
  assert.deepEqual(readRequestTrace(`[${lines.join(',')}]`).rows, r);
  assert.equal(readRequestTrace(lines.map(l => JSON.parse(l))).rows.length, 4);
  const bad = readRequestTrace(Buffer.from([`{"schema":"${SCHEMA}","event_type":"request_end","request":{}}`, '{"schema":"other"}', 'null', '{"cut', ''].join('\n')));
  assert.deepEqual([bad.rows.length, bad.counts.noRequestId, bad.counts.otherSchema, bad.counts.badLines], [0, 1, 2, 1]);
});

test('a row becomes queue, prefill, KV transfer and decode on the frontend clock', () => {
  const [a] = rows();
  const segs = rowSegments(a, { site: 'neocloud', shiftMs: 3 });
  const at = p => segs.find(s => s.phase === p);
  assert.equal(at('queue').start, a.receivedMs - 3);
  assert.ok(Math.abs(at('prefill').end - (a.receivedMs - 3 + 89)) < 1e-6, 'prefill ends at the first token');
  assert.equal(at('kv_transfer').estimated, 'upper bound');
  assert.ok(Math.abs(at('decode').start - at('kv_transfer').end) < 1e-6 && Math.abs(at('decode').end - (a.receivedMs - 3 + 508)) < 1e-6);
  // no request_received_ms: the end time less the total; no prefill time: prefill to the first token, derived
  const derived = rowSegments({ ...a, receivedMs: null, prefillMs: null, kvTransferMs: null }, {});
  assert.equal(derived.find(s => s.phase === 'frontend').start, a.eventMs - 508);
  assert.equal(derived.find(s => s.phase === 'prefill').derived, true);
  assert.equal(derived[0].site, 'dynamo');
  // no ttft: the first token is queue + prefill
  assert.ok(rowSegments({ ...a, ttftMs: null }).some(s => s.phase === 'decode'));
  assert.deepEqual(rowSegments({ ...a, receivedMs: null, eventMs: null }), []);
});

test('one request is followed across the Dynamo site and the AMD vLLM site, on corrected clocks', () => {
  const r = joinDynamo({ rows: rows(), requests: otlp() }, { known: known() });
  assert.equal(r.evidenceClass, 'synthetic');
  assert.equal(r.skew.before.startBeforeParent, 2);
  assert.equal(r.skew.after.startBeforeParent + r.skew.after.endAfterParent, 0);
  assert.equal(r.skew.frontendExchanges, 2);
  const off = Object.fromEntries(r.skew.domains.map(d => [d.domain, [d.method, d.offsetNs]]));
  assert.deepEqual(off['dyn-fe-1'], ['two-way', 3000000]);
  assert.deepEqual(off['mi300x-1'], ['two-way', -1500000]);
  assert.deepEqual(off['dyn-pf-1'], ['measured', 3000000]);
  const c = r.requests.find(q => q.key === 'req-c3');
  assert.equal(c.crossSite, true);
  assert.deepEqual(c.servingStacks, ['dynamo', 'vllm']);
  assert.deepEqual(c.sites.map(s => s.site), ['onprem', 'neocloud', 'onprem-amd']);
  assert.equal(c.dynamo.outcome, 'cancelled');
  assert.equal(c.dynamo.queueDepth, 41);
  assert.equal(c.totalMs, 900);
  assert.equal(c.byPhase.reduce((n, p) => n + p.ms, 0), 900, 'every millisecond is attributed once');
  assert.equal(c.bySite.find(s => s.site === 'neocloud').ms, 491);
  assert.equal(c.crossSiteHandoffMs, 9);
  const a = r.requests.find(q => q.key === 'req-a1');
  assert.match(a.dynamo.clock[0], /dyn-fe-1's corrected clock \(3 ms\)/);
  assert.equal(a.byPhase.find(p => p.phase === 'kv_transfer').ms, 6.1);
  // after correction the Dynamo row and the frontend span start together, 4 ms after the gateway called
  const fe = a.segments.find(s => s.name === 'http-request'), q = a.segments.find(s => s.phase === 'queue');
  assert.equal(fe.start, 6); assert.equal(q.start, 6);
  assert.equal(a.segments.find(s => s.name === 'handle_payload' && s.phase === 'decode').start, 96.1);
  assert.equal(r.checks.dynamoAndOtherEngine, 1);
  assert.equal(r.checks.rowsWithoutXRequestId, 1);
  assert.equal(r.checks.rowsWithoutFrontendSpan, 2);
  assert.ok(r.requests.some(x => x.key.startsWith('dynamo:')), 'a row without x-request-id is still shown alone');
  assert.equal(r.next.length, 2);
});

test('worker machines with only a one-way bound stay as recorded unless asked', () => {
  const r = joinDynamo({ rows: rows(), requests: otlp() });
  const pf = r.skew.domains.find(d => d.domain === 'dyn-pf-1');
  assert.deepEqual([pf.offsetNs, pf.leftAsRecorded], [null, 'bound']);
  assert.match(r.next.join(' '), /--known/);
  const bounds = joinDynamo({ rows: rows(), requests: otlp() }, { oneWayBounds: true });
  assert.equal(bounds.skew.domains.find(d => d.domain === 'dyn-pf-1').method, 'bound');
  assert.notEqual(bounds.skew.domains.find(d => d.domain === 'dyn-pf-1').offsetNs, null);
  // without the frontend exchange the frontend has only a bound too
  const oneWay = joinDynamo({ rows: rows(), requests: otlp() }, { frontendExchange: false });
  assert.equal(oneWay.skew.frontendExchanges, 0);
  assert.equal(oneWay.skew.domains.find(d => d.domain === 'dyn-fe-1').offsetNs, null);
  assert.match(oneWay.requests.find(q => q.key === 'req-a1').dynamo.clock[0], /uncorrected \(dyn-fe-1 not placed\)/);
  const raw = joinDynamo({ rows: rows(), requests: otlp() }, { noSkew: true });
  assert.equal(raw.skew.corrected, false);
  assert.equal(raw.skew.after.startBeforeParent, 2);
  assert.equal(raw.checks.rowsClockShifted, 0);
});

test('join keys: header attribute, trace context, ambiguous and unkeyed traces, duplicate rows', () => {
  const gw = env('gw', 'g', 'onprem', [
    sp('t1', 'a', '', 'POST /v1/chat/completions', 0, 100, { 'http.request.header.x-request-id': { arrayValue: { values: [S('k1')] } } }, 'SPAN_KIND_SERVER'),
    sp('t2', 'b', '', 'two keys', 0, 10, { x_request_id: 'k2' }), sp('t2', 'c', 'b', 'child', 1, 9, { x_request_id: 'k3' }),
    sp('t3', 'd', '', 'no key', 0, 10),
  ]);
  const remote = env('llm-d-decode', 'r', 'colo', [
    sp('t1', 'e', 'a', 'kv pull', 10, 20), sp('t1', 'f', 'a', 'decode step', 20, 50), sp('t1', 'g', 'a', 'prefill batch', 1, 10),
    sp('t1', 'h', 'a', 'scheduler queue', 0, 1), sp('t1', 'i', 'a', 'route', 0, 1), sp('t1', 'j', 'a', 'mystery', 50, 60, { 'aiinfra.path.phase': 'engine', 'aiinfra.path.site': 'colo-b' }),
    sp('t1', 'k', 'a', 'llm_request', 60, 90, { 'gen_ai.latency.time_in_queue': 0.005 }),
  ]);
  const misc = env('svc', 'm', 'x', [sp('t1', 'l', 'a', 'handle_payload', 1, 2, { component: 'router' }), sp('t1', 'n', 'a', 'other', 1, 2)], { 'aiinfra.stack': 'custom' });
  const sg = env('sglang', 's', 'x', [sp('t1', 'o', 'a', 'other', 1, 2)]);
  const anon = env('', 'z', 'x', [sp('t1', 'p', 'a', 'other', 1, 2), sp('t1', 'w', 'a', 'llm_request', 1, 2)]);
  const dyn = env('dynamo-frontend', 'fe', 'nc', [sp('t4', 'q', '', 'http-request', 0, 50, { request_id: 'rid-4', x_request_id: 'k4' })]);
  const nodyn = env('vllm-amd', 'v', 'amd', [sp('t5', 'u', '', 'llm_request', 0, 30, { 'gen_ai.latency.time_in_queue': 0.001, 'gen_ai.latency.time_in_model_prefill': 0.01 })]);
  const row = (requestId, x) => ({ requestId, xRequestId: x, model: 'm', receivedMs: 0, eventMs: 50, queueMs: 1, prefillMs: 2, ttftMs: 3, totalMs: 50,
    avgItlMs: null, kvTransferMs: null, kvHitRate: null, queueDepth: null, inputTokens: null, outputTokens: null, cachedTokens: null, prefillWorker: null, decodeWorker: null, finishReason: null });
  const r = joinDynamo({ rows: [row('rid-4', null), row('rid-5', 'k5'), row('rid-6', 'k5'), { ...row('rid-7', 'k7'), receivedMs: null, eventMs: null }], requests: [gw, remote, misc, sg, anon, dyn, nodyn] }, { noSkew: true });
  assert.equal(r.evidenceClass, 'as supplied');
  assert.equal(r.checks.ambiguousTraces, 1);
  assert.equal(r.checks.unkeyedTraces, 2);
  assert.equal(r.checks.duplicateRowKeys, 1);
  assert.equal(r.checks.rowsWithoutTiming, 1);
  assert.ok(!r.requests.some(q => q.key === 'k7'), 'a row with no time is counted, not drawn');
  const k1 = r.requests.find(q => q.key === 'k1');
  const ph = Object.fromEntries(k1.segments.map(s => [s.name, s.phase]));
  assert.deepEqual([ph['kv pull'], ph['decode step'], ph['prefill batch'], ph['scheduler queue'], ph.route, ph.mystery, ph.handle_payload, ph.other], ['kv_transfer', 'decode', 'prefill', 'queue', 'routing', 'engine', 'worker', 'other']);
  assert.deepEqual(k1.sites.map(s => s.stack).sort(), ['custom', 'gw', 'llm-d', 'llm-d', 'sglang', 'unknown', 'vllm']);
  assert.ok(k1.sites.some(s => s.site === 'colo-b'), 'aiinfra.path.site overrides the resource site');
  assert.equal(k1.segments.filter(s => s.name.startsWith('llm_request ')).length, 1, 'queue only: no prefill or decode laid out');
  assert.equal(r.requests.find(q => q.key === 'k4').dynamo.requestId, 'rid-4', 'a row without x-request-id joins its frontend span by request_id');
  assert.equal(r.requests.find(q => q.key === 'k5').dynamo.rows, 2);
  assert.match(r.next.join(' '), /more than one x-request-id/);
  assert.match(r.next.join(' '), /http\.request\.header\.x-request-id/);
  // nothing at all
  const empty = joinDynamo();
  assert.equal(empty.skew, null);
  assert.match(empty.next[0], /DYN_REQUEST_TRACE/);
});

test('attribution gives each instant to the most specific phase and counts gaps as untraced', () => {
  const a = attribute([{ phase: 'frontend', site: 's', start: 0, end: 10 }, { phase: 'prefill', site: 's', start: 2, end: 4 }, { phase: 'decode', site: '', start: 12, end: 14 }]);
  assert.deepEqual(a.byPhase.map(p => [p.phase, p.ms]).sort(), [['decode', 2], ['frontend', 8], ['prefill', 2], ['untraced', 2]]);
  assert.deepEqual(a.bySite.map(p => p.site).sort(), ['s', 'unlabelled', 'untraced']);
  assert.deepEqual(attribute([]), { totalMs: 0, byPhase: [], bySite: [] });
  assert.deepEqual(attribute([{ phase: 'queue', site: 's', start: 1, end: 1 }]).byPhase, [], 'a zero-length span takes no time');
  assert.equal(PHASES[0], 'kv_transfer');
});

test('metrics: OTLP/JSON, JSON lines, Prometheus text; only the listed families', () => {
  const m = readMetrics(fs.readFileSync(EX('dynamo-synthetic-metrics.json'), 'utf8'));
  const ttft = m.families.find(f => f.name === 'dynamo_frontend_time_to_first_token_seconds');
  assert.deepEqual([ttft.site, ttft.count, ttft.meanMs, ttft.labels], ['neocloud', 1200, 155, 'model=llama-3.3-70b-instruct']);
  assert.equal(m.families.find(f => f.name === 'dynamo_frontend_queued_requests').value, 41);
  assert.equal(m.otherDynamoFamilies, 1);
  const one = JSON.stringify(JSON.parse(fs.readFileSync(EX('dynamo-synthetic-metrics.json'), 'utf8')));
  assert.equal(readMetrics(`${one}\n${one}\n`).families.find(f => f.name === 'dynamo_frontend_time_to_first_token_seconds').count, 2400);
  assert.equal(readMetrics(`[${one}]`).families.length, 4);
  const p = readMetrics(fs.readFileSync(EX('dynamo-synthetic-vllm-amd.prom'), 'utf8'), { site: 'onprem-amd' });
  assert.deepEqual(p.families.map(f => [f.name, f.meanMs]), [['vllm:request_queue_time_seconds', 11], ['vllm:time_to_first_token_seconds', 140]]);
  const sum = { resourceMetrics: [{ resource: {}, scopeMetrics: [{ metrics: [{ name: 'dynamo_frontend_queued_requests', sum: { dataPoints: [{ asDouble: 2 }] } }, { name: 'dynamo_frontend_request_duration_seconds', histogram: { dataPoints: [{}] } }] }] }] };
  const s = readMetrics(JSON.stringify(sum), { site: 'here' }).families;
  assert.deepEqual(s.map(f => [f.site, f.value ?? f.meanMs]), [['here', 2], ['here', null]]);
  assert.equal(readMetrics('dynamo_frontend_queued_requests 3\ndynamo_frontend_request_duration_seconds_count 0\n').families.length, 2);
  assert.throws(() => readMetrics('{"not":"metrics"}'), /OTLP\/JSON/);
  for (const [name] of METRICS) assert.match(name, /^(dynamo_|trtllm_|vllm:)/);
});

test('every upstream name the code reads is in the doc\'s mapping table', () => {
  const doc = fs.readFileSync(path.join(DIR, '..', 'docs', 'DYNAMO.md'), 'utf8');
  for (const [, name] of FIELDS) assert.ok(doc.includes(`\`${name}\``), `docs/DYNAMO.md is missing ${name}`);
  for (const [name] of METRICS) assert.ok(doc.includes(`\`${name}\``), `docs/DYNAMO.md is missing ${name}`);
  assert.ok(fs.readFileSync(path.join(DIR, '..', 'README.md'), 'utf8').includes('docs/DYNAMO.md'));
});

test('cli: text, --json, --request, --segments, gzip input and errors', () => {
  const base = ['--dynamo', EX('dynamo-synthetic-request-trace.jsonl'), '--otlp', EX('dynamo-synthetic-otlp.json'), '--otlp', EX('dynamo-synthetic-other-sites.json')];
  const t = run(...base, '--metrics', EX('dynamo-synthetic-metrics.json'), '--metrics', `onprem-amd=${EX('dynamo-synthetic-vllm-amd.prom')}`, '--known', EX('dynamo-synthetic-known-offsets.json'), '--limit', '2');
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /synthetic example \(not field evidence\)/);
  assert.match(t.stdout, /1 other row skipped/);
  assert.match(t.stdout, /2 -> 0 ordering violations/);
  assert.match(t.stdout, /… 3 more/);
  assert.match(t.stdout, /onprem-amd {3}vllm:time_to_first_token_seconds\{model_name=llama-3\.3-70b-instruct\} {2}mean 140 ms over 900/);
  assert.match(t.stdout, /1 other dynamo_\* families present/);
  const j = JSON.parse(run(...base, '--json', '--ref-site', 'onprem', '--site-key', 'site', '--dynamo-site', 'nc').stdout);
  assert.equal(j.requests.length, 5);
  assert.equal(j.input[0].otherEvents.router_selection, 1);
  assert.ok(j.requests.some(q => q.sites.some(s => s.site === 'nc')));
  const one = run(...base, '--request', 'req-c3', '--no-skew');
  assert.match(one.stdout, /not corrected: --no-skew/);
  assert.match(one.stdout, /llm_request prefill \(derived\)/);
  assert.match(one.stdout, /outcome cancelled/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dynamo-'));
  const gz = path.join(dir, 'trace.000000.jsonl.gz');
  fs.writeFileSync(gz, zlib.gzipSync(fs.readFileSync(EX('dynamo-synthetic-request-trace.jsonl'))));
  const only = run('--dynamo', gz, '--segments');
  assert.match(only.stdout, /Clocks: no OTLP traces/);
  assert.match(only.stdout, /request_end kv_transfer \(upper bound\)/);
  assert.match(only.stdout, /Next: Send an x-request-id/);
  const quiet = run('--otlp', EX('dynamo-synthetic-other-sites.json'));
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.match(quiet.stdout, /Turn on Dynamo request traces/);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.match(run('--help').stdout, /dynamo\.request\.trace\.v1/);
  for (const [args, msg] of [[[], /--dynamo or --otlp is required/], [[...base, '--request', 'nope'], /no request with key nope/], [[...base, '--limit', 'x'], /--limit takes a whole number/]]) {
    const e = run(...args);
    assert.equal(e.status, 1);
    assert.match(e.stderr, /^hybrid dynamo: /);
    assert.match(e.stderr, msg);
  }
});
