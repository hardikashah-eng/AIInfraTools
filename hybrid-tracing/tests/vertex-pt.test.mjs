import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fromTimeSeries, fromRows, analyze, PREFIX } from '../src/vertex-pt.mjs';

const EXAMPLE = new URL('../examples/vertex-pt-timeseries.json', import.meta.url).pathname;
const CLI = new URL('../tools/hybrid.mjs', import.meta.url).pathname;
const doc = () => JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
const run = (...args) => spawnSync(process.execPath, [CLI, 'vertex-pt', ...args], { encoding: 'utf8' });

const T = t => new Date(t * 1000).toISOString();
const res = { type: 'aiplatform.googleapis.com/PublisherModel', labels: { location: 'europe-west4', model_user_id: 'm' } };
const gauge = (metric, vals, labels = {}) => ({ metric: { type: PREFIX + metric, labels }, resource: res, points: vals.map((v, i) => ({ interval: { endTime: T(1000 + 60 * i) }, value: { doubleValue: v } })) });
const count = (metric, vals, labels = {}) => ({ metric: { type: PREFIX + metric, labels }, resource: res, points: vals.map((v, i) => ({ interval: { startTime: T(940 + 60 * i), endTime: T(1000 + 60 * i) }, value: { int64Value: String(v) } })) });
const one = series => analyze(fromTimeSeries({ timeSeries: series })).models[0];

test('the example: a saturated model that spills in bursts, one with idle GSUs, one with no order', () => {
  const r = analyze(fromTimeSeries(doc()));
  assert.equal(r.verdict, 'spilling');
  assert.deepEqual(r.counts, { error: 0, warning: 2, info: 3 });
  const flash = r.models.find(m => m.model === 'gemini-2.5-flash @ us-central1');
  assert.equal(flash.gsus, 25); assert.equal(flash.limitPerSecond, 67250); assert.equal(flash.perGsu, 2690);
  assert.equal(flash.intervals, 30);
  assert.equal(flash.utilization.peak, 98); assert.equal(flash.utilization.atLimit, 0);
  assert.deepEqual(flash.gsusNeeded, { peak: 25, p95: 25 });
  assert.equal(flash.spilloverShare, 2.7);
  assert.deepEqual(flash.ttftMsByType, { dedicated: 410, spillover: 690 });
  const spill = r.findings.find(f => f.id === 'spillover');
  assert.equal(spill.severity, 'warning');
  assert.match(spill.message, /2\.7% of tokens spilled to pay-as-you-go \(2\.9% of invocations\)/);
  assert.match(spill.message, /690 ms for the first token against 410 ms/);
  assert.match(spill.advice, /bursts shorter than the metric's interval/, 'p95 under the limit: bursts, not a steady overflow');
  const pro = r.models.find(m => m.model.startsWith('gemini-2.5-pro'));
  assert.deepEqual(pro.gsusNeeded, { peak: 4, p95: 4 });
  assert.match(r.findings.find(f => f.id === 'idle-gsus').message, /^6 of 10 GSUs above the measured peak \(p95 needs 4\)$/);
  assert.equal(r.findings.find(f => f.id === 'shared-traffic').model, pro.model);
  assert.equal(r.findings.find(f => f.id === 'no-dedicated-limit').model, 'gemini-2.5-flash-lite @ us-central1');
  assert.deepEqual(r.findings.map(f => f.severity), ['warning', 'warning', 'info', 'info', 'info'], 'sorted by severity');
});

test('series parsing: metric types, distributions, models and skipped series', () => {
  const { points, skipped } = fromTimeSeries([{ timeSeries: [
    gauge('dedicated_gsu_limit', [2]),
    { metric: { type: PREFIX + 'first_token_latencies', labels: { request_type: 'dedicated' } }, resource: res, points: [{ interval: { endTime: T(1000) }, value: { distributionValue: { count: '10', mean: 250 } } }] },
    { metric: { type: 'aiplatform.googleapis.com/prediction/online/response_count' }, resource: res, points: [] },
    { metric: { type: PREFIX + 'token_count' }, resource: { labels: {} }, points: [] },
  ] }]);
  assert.deepEqual(points, [
    { t: 1000, model: 'm @ europe-west4', metric: 'dedicated_gsu_limit', traffic: null, value: 2 },
    { t: 1000, model: 'm @ europe-west4', metric: 'first_token_latencies', traffic: 'dedicated', value: 250, count: 10 },
  ]);
  assert.equal(skipped.length, 2);
  assert.match(skipped[0], /response_count: not a Provisioned Throughput metric/);
  assert.match(skipped[1], /no model label/);
  // --model-label picks one label; a missing one skips the series
  assert.equal(fromTimeSeries({ timeSeries: [gauge('dedicated_gsu_limit', [2])] }, { modelLabel: 'location' }).points[0].model, 'europe-west4');
  assert.equal(fromTimeSeries({ timeSeries: [gauge('dedicated_gsu_limit', [2])] }, { modelLabel: 'nope' }).skipped.length, 1);
  // resource labels with no "model" in their names: all of them, the location kept apart
  const other = fromTimeSeries({ metric: { type: PREFIX + 'dedicated_gsu_limit' }, resource: { labels: { location: 'us-east5', publisher: 'anthropic', endpoint: 'e1' } }, points: [{ interval: { endTime: T(5) }, value: { doubleValue: 1 } }] });
  assert.equal(other.points[0].model, 'e1 anthropic @ us-east5');
});

test('traffic type: request_type, else the label whose value is dedicated, spillover or shared', () => {
  const p = fromTimeSeries({ timeSeries: [count('model_invocation_count', [5], { kind: 'Spillover' })] }).points[0];
  assert.equal(p.traffic, 'spillover');
});

test('only the dedicated line counts against the limit when consumption carries a traffic type', () => {
  const m = one([gauge('dedicated_gsu_limit', [1, 1]), gauge('dedicated_token_limit', [100, 100]),
    gauge('consumed_token_throughput', [50, 60], { request_type: 'dedicated' }), gauge('consumed_token_throughput', [500, 500], { request_type: 'shared' })]);
  assert.equal(m.utilization.peak, 60);
  const untyped = one([gauge('dedicated_gsu_limit', [1, 1]), gauge('dedicated_token_limit', [100, 100]), gauge('consumed_token_throughput', [50, 120])]);
  assert.equal(untyped.utilization.peak, 120); assert.equal(untyped.utilization.atLimit, 1);
  assert.deepEqual(untyped.gsusNeeded, { peak: 2, p95: 2 });
});

test('a limit that changes mid-window (GSUs added) is matched to each interval', () => {
  const m = one([gauge('dedicated_gsu_limit', [1, 1, 2, 2]), gauge('dedicated_token_limit', [100, 100, 200, 200]), gauge('consumed_token_throughput', [90, 90, 90, 90])]);
  assert.equal(m.utilization.peak, 90); assert.equal(m.utilization.mean, 67.5);
  assert.equal(m.gsus, 2); assert.equal(m.perGsu, 100);
});

test('saturation, a spillover error at --spill-error, and the thresholds are checked', () => {
  const series = [gauge('dedicated_gsu_limit', [4, 4, 4]), gauge('dedicated_token_limit', [400, 400, 400]), gauge('consumed_token_throughput', [390, 400, 400]),
    count('token_count', [1000, 1000, 1000], { request_type: 'dedicated' }), count('token_count', [300, 0, 0], { request_type: 'spillover' })];
  const r = analyze(fromTimeSeries({ timeSeries: series }));
  assert.equal(r.verdict, 'spilling');
  const spill = r.findings.find(f => f.id === 'spillover');
  assert.equal(spill.severity, 'warning'); // 9.1% < 10%
  assert.match(spill.advice, /Add GSUs/, 'p95 at the limit: a steady overflow');
  assert.equal(analyze(fromTimeSeries({ timeSeries: series }), { spillErrorPct: 5 }).findings.find(f => f.id === 'spillover').severity, 'error');
  assert.ok(r.findings.some(f => f.id === 'saturated'));
  const calm = [gauge('dedicated_gsu_limit', [4, 4, 4]), gauge('dedicated_token_limit', [400, 400, 400]), gauge('consumed_token_throughput', [300, 340, 350])];
  assert.ok(!analyze(fromTimeSeries({ timeSeries: calm })).findings.some(f => f.id === 'saturated'), 'p95 87.5% < 90%');
  assert.ok(analyze(fromTimeSeries({ timeSeries: calm }), { nearPct: 85 }).findings.some(f => f.id === 'saturated'));
  assert.throws(() => analyze({ points: [] }, { nearPct: 0 }), /--near/);
  assert.throws(() => analyze({ points: [] }, { spillErrorPct: 120 }), /--spill-error/);
});

test('GSUs bought but every request went shared or spilled: pt-unused', () => {
  const r = analyze(fromTimeSeries({ timeSeries: [gauge('dedicated_gsu_limit', [3]), gauge('dedicated_token_limit', [300]), gauge('consumed_token_throughput', [0]),
    count('model_invocation_count', [40], { request_type: 'shared' })] }));
  assert.equal(r.verdict, 'unused');
  assert.match(r.findings[0].message, /^3 GSUs bought, but no traffic ran on them/);
  assert.ok(!r.findings.some(f => f.id === 'idle-gsus'), 'no sizing advice from a model that carries nothing');
});

test('character-based models are read in characters', () => {
  const m = one([gauge('dedicated_gsu_limit', [1]), gauge('dedicated_character_limit', [4000]), gauge('consumed_throughput', [1000]),
    count('character_count', [60000], { request_type: 'dedicated' })]);
  assert.equal(m.unit, 'characters'); assert.equal(m.utilization.peak, 25); assert.deepEqual(m.charactersByType, { dedicated: 60000 });
});

test('rows from any tool', () => {
  const { points, skipped } = fromRows([
    { time: '2026-12-30T14:01:00Z', metric: 'dedicated_gsu_limit', model: 'x', value: '2' },
    { time: '2026-12-30T14:01:00Z', metric: PREFIX + 'dedicated_token_limit', model: 'x', value: 200 },
    { time: 1798639260000, metric: 'consumed_token_throughput', model: 'x', value: 150 },
    { time: '2026-12-30T14:01:00Z', metric: 'token_count', model: 'x', traffic: 'Spillover', value: 10 },
    { time: '2026-12-30T14:01:00Z', metric: 'bogus', model: 'x', value: 1 },
    { time: 'not a time', metric: 'token_count', model: 'x', value: 1 },
  ]);
  assert.equal(points.length, 4); assert.equal(skipped.length, 2);
  assert.equal(points[2].t, 1798639260, 'milliseconds become seconds');
  assert.equal(points[3].traffic, 'spillover');
});

test('CLI: table, --json, --fail, and usage errors', () => {
  const txt = run('--metrics', EXAMPLE);
  assert.equal(txt.status, 0, txt.stderr);
  assert.match(txt.stdout, /^Vertex AI Provisioned Throughput: spilling \(0 error, 2 warning, 3 info\) across 3 models/);
  assert.match(txt.stdout, /gemini-2\.5-pro @ us-central1\s+10\s+650\s+35%\s+34\.9%\s+4\/4/);
  const j = run('--metrics', EXAMPLE, '--json');
  assert.equal(JSON.parse(j.stdout).models.length, 3);
  assert.equal(run('--metrics', EXAMPLE, '--fail').status, 0);
  assert.equal(run('--metrics', EXAMPLE, '--fail', '--spill-error', '2').status, 3);
  assert.match(run('--help').stdout, /aiinfra hybrid vertex-pt --metrics FILE/);
  const none = run();
  assert.equal(none.status, 1); assert.match(none.stderr, /^hybrid vertex-pt: --metrics is required/);
  assert.match(run('--metrics', EXAMPLE, '--near', 'x').stderr, /--near takes a percent \(got x\)/);
  assert.match(run('--metrics', EXAMPLE, '--model-label', 'a b').stderr, /--model-label takes a label name/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpt-'));
  const csv = path.join(dir, 'rows.csv');
  fs.writeFileSync(csv, '\ufefftime,metric,model,request_type,value\n2026-12-30T14:01:00Z,dedicated_gsu_limit,x,,2\n2026-12-30T14:01:00Z,dedicated_token_limit,x,,200\n2026-12-30T14:01:00Z,consumed_token_throughput,x,,190\n');
  const rows = run('--metrics', csv, '--json');
  assert.equal(rows.status, 0, rows.stderr);
  assert.equal(JSON.parse(rows.stdout).models[0].utilization.peak, 95);
  const empty = path.join(dir, 'empty.json');
  fs.writeFileSync(empty, '{"timeSeries": []}');
  assert.match(run('--metrics', empty).stderr, /no Provisioned Throughput points/);
  fs.rmSync(dir, { recursive: true, force: true });
});
