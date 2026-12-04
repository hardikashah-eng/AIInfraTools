import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnosePaths, requestsFromPathOtlp } from '../src/path-diagnose.mjs';

const attempt = (overrides = {}) => ({ id: 'a', site: 'local', outcome: 'succeeded', elapsedMs: 50, engineFirstContentMs: 20, deliveryMs: 10, ...overrides });
const req = (attempts, clientFirstContentMs = 50, over = {}) => ({ id: 'r', attempts, clientFirstContentMs, ...over });
const one = (r, options) => diagnosePaths([r], options)[0];

test('only observed spans count; obscured latency and missing data remain unknown', () => {
  assert.equal(one(req([attempt()])).diagnosis, 'no-large-component');
  assert.equal(one(req([attempt({ engineFirstContentMs: 140 })], 160), { sloMs: 100 }).slo, 'missed');
  assert.equal(one(req([attempt({ engineFirstContentMs: 140 })], 160)).diagnosis, 'engine');
  assert.equal(one(req([attempt({ deliveryMs: 140 })], 170)).diagnosis, 'delivery');
  assert.equal(one(req([attempt({ engineFirstContentMs: 130, deliveryMs: 140 })], 300)).diagnosis, 'multiple');
  assert.equal(one(req([attempt({ engineFirstContentMs: 500 })])).diagnosis, 'unknown');
  assert.match(one(req([attempt()], 300)).gaps[0], /unexplained/);
  assert.equal(one(req([attempt({ deliveryMs: undefined })], 220)).diagnosis, 'unknown');
  assert.equal(one(req([attempt()], null)).slo, 'unknown');
  assert.equal(one(req([attempt()], 50), { sloMs: 100 }).slo, 'met');
});

test('fallback keeps each attempt, accounts for failed elapsed time, and rejects ambiguous order', () => {
  const failed = attempt({ outcome: 'failed', elapsedMs: 150 });
  const won = attempt({ id: 'b', site: 'cloud', replica: 'p2', transport: { pathId: 'p', rttMs: 4, retransmits: 0, source: 'tcp' } });
  const report = one(req([failed, won], 190));
  assert.equal(report.diagnosis, 'fallback');
  assert.equal(report.failedAttemptMs, 150);
  assert.deepEqual(report.attempts.map(a => [a.id, a.site, a.outcome]), [['a', 'local', 'failed'], ['b', 'cloud', 'succeeded']]);
  assert.deepEqual(report.attempts[1].transport, { pathId: 'p', rttMs: 4, retransmits: 0, source: 'tcp' });
  assert.equal(one(req([failed, won], 190, { ordered: false })).diagnosis, 'unknown');
  assert.equal(one(req([attempt(), won], 190)).diagnosis, 'unknown');
  assert.equal(one(req([failed, { ...won, id: 'a' }], 190)).diagnosis, 'unknown');
  assert.equal(one(req([{ ...failed, elapsedMs: null }, won], 190)).diagnosis, 'unknown');
  assert.equal(one(req([{ ...failed, outcome: 'canceled' }, won], 190)).diagnosis, 'unknown');
});

test('requires unique IDs and valid thresholds', () => {
  assert.throws(() => diagnosePaths([req([]), req([])]), /unique/);
  assert.throws(() => diagnosePaths(null), /array/);
  assert.throws(() => diagnosePaths([], { thresholdMs: 0 }), /positive/);
  assert.throws(() => diagnosePaths([], { sloMs: '100' }), /positive/);
  assert.equal(one(req(null)).diagnosis, 'unknown');
  assert.throws(() => requestsFromPathOtlp(null), /array/);
});

const attr = (key, value) => ({ key, value: typeof value === 'number' ? { intValue: String(value) } : { stringValue: value } });
const role = value => attr('aiinfra.path.role', value);
const a = (key, value) => attr('aiinfra.path.' + key, value);
const time = n => String(90071992547409920n + BigInt(n) * 1000000n);
const span = (spanId, parentSpanId, start, end, attributes, content) => ({
  traceId: 'trace', spanId, parentSpanId, startTimeUnixNano: time(start), endTimeUnixNano: time(end), attributes,
  events: content == null ? [] : [{ name: 'aiinfra.first_content', timeUnixNano: time(content) }],
});
const envelope = (spans, tags = []) => ({ resourceSpans: [{ resource: { attributes: tags }, scopeSpans: [{ spans }] }] });
const root = span('r', undefined, 0, 210, [role('request')], 190);
const fail = span('a', 'r', 0, 150, [role('attempt'), a('attempt_order', 1), a('site', 'local'), a('outcome', 'failed')]);
const succeed = span('b', 'r', 150, 210, [role('attempt'), a('attempt_order', 2), a('site', 'cloud'), a('outcome', 'succeeded'), a('delivery_ms', 10)]);

test('OTLP links to the nearest owning attempt and uses only within-span elapsed time', () => {
  const trace = requestsFromPathOtlp([
    envelope([succeed, fail, root]),
    envelope([span('e2', 'b', 4000, 4050, [role('engine'), a('queue_ms', 9)], 4020)], [attr('k8s.pod.name', 'win')]),
    envelope([span('e1', 'a', 8000, 8100, [role('engine')], 8050)], [attr('k8s.pod.name', 'loser')]),
  ]);
  assert.equal(trace.length, 1);
  assert.deepEqual(trace[0].attempts.map(x => [x.id, x.site, x.replica, x.engineFirstContentMs]), [
    ['a', 'local', 'loser', 50], ['b', 'cloud', 'win', 20],
  ]);
  const report = diagnosePaths(trace)[0];
  assert.equal(report.clientFirstContentMs, 190);
  assert.equal(report.attempts[1].queueMs, 9);
  assert.equal(report.diagnosis, 'fallback');
});

test('unmarked, duplicate roots, invalid times and ambiguous engine spans do not turn into signal', () => {
  assert.deepEqual(requestsFromPathOtlp([envelope([succeed])]), []);
  assert.deepEqual(requestsFromPathOtlp([envelope([root, { ...root, spanId: 'extra' }])]), []);
  const broken = { ...succeed, endTimeUnixNano: 'invalid', attributes: [role('attempt'), a('site', 'cloud'), a('outcome', 'succeeded')] };
  const engine = span('e', 'b', 12, 40, [role('engine')], 22);
  const trace = requestsFromPathOtlp([envelope([root, fail, broken, engine, { ...engine, spanId: 'e2' }, { spanId: '' }])]);
  assert.equal(trace[0].ordered, false);
  assert.equal(trace[0].attempts[1].engineFirstContentMs, null);
  assert.equal(trace[0].attempts[1].elapsedMs, null);
  assert.equal(diagnosePaths(trace)[0].diagnosis, 'unknown');
});
