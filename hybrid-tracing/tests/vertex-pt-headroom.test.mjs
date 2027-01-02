import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromTimeSeries, analyze, PREFIX } from '../src/vertex-pt.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '../tools/hybrid.mjs');
const T = t => new Date(t * 1000).toISOString();
const res = { type: 'aiplatform.googleapis.com/PublisherModel', labels: { location: 'us-central1', model_user_id: 'demo' } };
const gauge = (metric, vals, labels = {}) => ({ metric: { type: PREFIX + metric, labels }, resource: res, points: vals.map((v, i) => ({ interval: { endTime: T(1000 + 60 * i) }, value: { doubleValue: v } })) });
const count = (metric, vals, labels = {}) => ({ metric: { type: PREFIX + metric, labels }, resource: res, points: vals.map((v, i) => ({ interval: { startTime: T(940 + 60 * i), endTime: T(1000 + 60 * i) }, value: { int64Value: v } })) });

// 4 GSUs at 1,000 tokens per second each (4,000 in all); dedicated consumption at `peak` on every interval
function fourGsus(peak) {
  const n = 5;
  const flat = v => Array(n).fill(v);
  return analyze(fromTimeSeries({ timeSeries: [
    gauge('dedicated_gsu_limit', flat(4)),
    gauge('dedicated_token_limit', flat(4000)),
    gauge('consumed_token_throughput', flat(peak), { request_type: 'dedicated' }),
    count('model_invocation_count', flat(10), { request_type: 'dedicated' }),
    count('token_count', flat(100000), { request_type: 'dedicated' }),
  ] })).models[0];
}

test('the headroom recommendation is the GSUs that keep the measured peak at the headroom share of the limit', () => {
  const m = fourGsus(3300);
  assert.equal(m.perGsu, 1000);
  assert.equal(m.gsusNeeded.peak, 4, '3,300 tokens a second needs 4 GSUs at 100%');
  assert.equal(m.headroomPct, 80);
  assert.equal(m.gsusRecommended.peak, 5, '3,300 at 80% of 1,000 a second per GSU needs ceil(4.125) = 5');
  assert.equal(m.gsusRecommended.p95, 5);
});

test('a peak that fits with headroom does not get a headroom-thin finding', () => {
  const m = fourGsus(2000);
  assert.equal(m.gsusRecommended.peak, 3);
  const r = analyze(fromTimeSeries({ timeSeries: [gauge('dedicated_gsu_limit', Array(5).fill(4)), gauge('dedicated_token_limit', Array(5).fill(4000)), gauge('consumed_token_throughput', Array(5).fill(2000), { request_type: 'dedicated' }), count('model_invocation_count', Array(5).fill(10), { request_type: 'dedicated' })] }));
  assert.equal(r.findings.filter(f => f.id === 'headroom-thin').length, 0);
});

test('bought GSUs that carry the peak but not at the headroom share: headroom-thin, with the recommended count', () => {
  const r = analyze(fromTimeSeries({ timeSeries: [
    gauge('dedicated_gsu_limit', Array(5).fill(4)),
    gauge('dedicated_token_limit', Array(5).fill(4000)),
    gauge('consumed_token_throughput', Array(5).fill(3300), { request_type: 'dedicated' }),
    count('model_invocation_count', Array(5).fill(10), { request_type: 'dedicated' }),
    count('token_count', Array(5).fill(100000), { request_type: 'dedicated' }),
  ] }));
  const f = r.findings.find(x => x.id === 'headroom-thin');
  assert.ok(f, 'the finding is raised');
  assert.equal(f.severity, 'info');
  assert.match(f.message, /needs 5/);
  assert.match(f.message, /about 25% spills/);
  assert.match(f.advice, /Add GSUs to 5/);
});

test('a model that already spills or is saturated gets those findings, not headroom-thin', () => {
  const r = analyze(fromTimeSeries({ timeSeries: [
    gauge('dedicated_gsu_limit', Array(5).fill(4)),
    gauge('dedicated_token_limit', Array(5).fill(4000)),
    gauge('consumed_token_throughput', Array(5).fill(3800), { request_type: 'dedicated' }),
    count('model_invocation_count', Array(5).fill(10), { request_type: 'dedicated' }),
    count('model_invocation_count', Array(5).fill(2), { request_type: 'spillover' }),
  ] }));
  assert.equal(r.findings.filter(f => f.id === 'headroom-thin').length, 0);
  assert.ok(r.findings.some(f => f.id === 'saturated' || f.id === 'spillover'));
});

test('--headroom sets the share, and is checked', () => {
  const series = [gauge('dedicated_gsu_limit', Array(5).fill(4)), gauge('dedicated_token_limit', Array(5).fill(4000)), gauge('consumed_token_throughput', Array(5).fill(3300), { request_type: 'dedicated' }), count('model_invocation_count', Array(5).fill(10), { request_type: 'dedicated' })];
  const at90 = analyze(fromTimeSeries({ timeSeries: series }), { headroomPct: 90 }).models[0];
  assert.equal(at90.gsusRecommended.peak, 4, '3,300 at 90% of 1,000 needs ceil(3.67) = 4');
  assert.throws(() => analyze(fromTimeSeries({ timeSeries: series }), { headroomPct: 0 }), /--headroom takes a percent above 0/);
  assert.throws(() => analyze(fromTimeSeries({ timeSeries: series }), { headroomPct: 120 }), /--headroom/);
});

test('the CLI takes --headroom, reports the recommendation in JSON, and refuses a bad value', () => {
  const example = path.join(HERE, '../examples/vertex-pt-timeseries.json');
  const ok = spawnSync(process.execPath, [CLI, 'vertex-pt', '--metrics', example, '--headroom', '70', '--json'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  const r = JSON.parse(ok.stdout);
  assert.equal(r.models[0].headroomPct, 70);
  assert.ok(r.models.every(m => m.gsusRecommended && 'peak' in m.gsusRecommended));
  const bad = spawnSync(process.execPath, [CLI, 'vertex-pt', '--metrics', example, '--headroom', 'x'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--headroom takes a percent/);
});
