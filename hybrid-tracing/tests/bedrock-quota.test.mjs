// aiinfra hybrid bedrock-quota: Bedrock TPM quota headroom from CloudWatch. The example metrics are synthetic, shaped
// as `aws cloudwatch get-metric-data` returns them for the queries the command writes; metric names, the quota formula
// and the reservation follow AWS's runtime metrics and token burndown pages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { queries, fromGetMetricData, fromRows, perModel, analyze, METRICS, NAMESPACE, SOURCES } from '../src/bedrock-quota.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EX = f => path.join(ROOT, 'examples', f);
const cli = (args, opts = {}) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'hybrid.mjs'), 'bedrock-quota', ...args], { encoding: 'utf8', ...opts });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bedrock-quota-'));
const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, typeof text === 'string' ? text : JSON.stringify(text)); return f; };
const S46 = 'us.anthropic.claude-sonnet-4-6-v1', S45 = 'us.anthropic.claude-sonnet-4-5-v1';
const example = () => fromGetMetricData(JSON.parse(fs.readFileSync(EX('bedrock-quota-metrics.json'), 'utf8'))).points;
const T0 = Date.parse('2026-12-23T14:00:00Z') / 1000;
// one model, minute by minute: { metric: [values…] }
const rows = (model, series, period = 60) => Object.entries(series).flatMap(([metric, vs]) => vs.map((value, i) => ({ t: T0 + i * period, model, metric, value, period })));
const find = (r, id, model) => r.findings.find(f => f.id === id && (!model || f.model === model));
const ids = r => r.findings.map(f => f.id).sort();

test('queries: one per runtime metric and ModelId, labelled so results name themselves', () => {
  const q = queries([S46], { period: 60 });
  assert.equal(q.length, Object.keys(METRICS).length);
  assert.deepEqual(q[0], { Id: 'm0_0', Label: `Invocations ${S46}`, ReturnData: true, MetricStat: { Metric: { Namespace: NAMESPACE, MetricName: 'Invocations', Dimensions: [{ Name: 'ModelId', Value: S46 }] }, Period: 60, Stat: 'Sum' } });
  assert.equal(q.find(x => x.MetricStat.Metric.MetricName === 'TimeToFirstToken').MetricStat.Stat, 'Average');
  assert.ok(q.every(x => /^[a-z][a-zA-Z0-9_]*$/.test(x.Id)), 'GetMetricData ids start with a lower-case letter');
  assert.deepEqual(JSON.parse(fs.readFileSync(EX('bedrock-quota-queries.json'), 'utf8')), queries([S46, S45]), 'the example queries are what --emit-queries writes');
  assert.throws(() => queries([]), /at least one/);
  for (const p of [30, 90, 60.5]) assert.throws(() => queries([S46], { period: p }), /--period/);
});

test('GetMetricData: labels or queries name a series; pages merge; ContextWindow and other namespaces are skipped', () => {
  const q = [
    { Id: 'a', MetricStat: { Metric: { Namespace: NAMESPACE, MetricName: 'InputTokenCount', Dimensions: [{ Name: 'ModelId', Value: S46 }] }, Period: 300, Stat: 'Sum' } },
    { Id: 'b', MetricStat: { Metric: { Namespace: NAMESPACE, MetricName: 'InputTokenCount', Dimensions: [{ Name: 'ModelId', Value: S46 }, { Name: 'ContextWindow', Value: '1M' }] }, Period: 60, Stat: 'Sum' } },
    { Id: 'c', MetricStat: { Metric: { Namespace: 'AWS/BedrockMantle', MetricName: 'InputTokenCount', Dimensions: [{ Name: 'ModelId', Value: S46 }] }, Period: 60, Stat: 'Sum' } },
    { Id: 'd', MetricStat: { Metric: { Namespace: NAMESPACE, MetricName: 'Invocations', Dimensions: [] }, Period: 60, Stat: 'Sum' } },
    { Id: 'e', Expression: 'SUM(METRICS())' },
  ];
  const page = (ts, vs) => ({ MetricDataResults: [{ Id: 'a', Label: 'InputTokenCount', Timestamps: ts, Values: vs }, { Id: 'b', Timestamps: ts, Values: vs }, { Id: 'c', Timestamps: ts, Values: vs }, { Id: 'd', Timestamps: ts, Values: vs }, { Id: 'e', Label: 'total', Timestamps: ts, Values: vs }, { Id: 'f', Label: `OutputTokenCount ${S45}`, Timestamps: ts, Values: vs }] });
  const r = fromGetMetricData([page(['2026-12-23T14:00:00Z'], [10]), page(['2026-12-23T14:05:00Z'], [20])], q);
  assert.deepEqual(r.points.map(p => [p.metric, p.model, p.value, p.period]), [['InputTokenCount', S46, 10, 300], ['OutputTokenCount', S45, 10, 60], ['InputTokenCount', S46, 20, 300], ['OutputTokenCount', S45, 20, 60]]);
  assert.equal(r.skipped.length, 8);
  assert.ok(r.skipped.some(s => /ContextWindow/.test(s)) && r.skipped.some(s => /AWS\/BedrockMantle/.test(s)) && r.skipped.some(s => /no ModelId/.test(s)) && r.skipped.some(s => /--queries/.test(s)));
  assert.deepEqual(fromGetMetricData({ MetricDataResults: [{ Id: 'x', Label: `Invocations ${S46}`, Timestamps: [1798034400000, 'nope'], Values: [3, 4] }] }).points.map(p => [p.t, p.value]), [[1798034400, 3]], 'epoch milliseconds; unreadable times are dropped');
});

test('rows: CSV or JSON lines with t, model, metric, value; what is skipped', () => {
  const r = fromRows([{ timestamp: '2026-12-23T14:00:00Z', ModelId: S46, metric: 'InvocationThrottles', value: '3' }, { t: 1798034400, model: S46, metric: 'Unknown', value: 1 }, { t: 'x', model: S46, metric: 'Invocations', value: 1 }, { t: 1798034400, model: S46, metric: 'Invocations', value: 1, ContextWindow: '1M' }, null]);
  assert.deepEqual(r.points.map(p => [p.metric, p.value]), [['InvocationThrottles', 3]]);
  assert.equal(r.skipped.length, 3);
});

test('--quota and --max-tokens: per model or for every model', () => {
  assert.deepEqual(perModel([`${S46}=1000000`, '400000'], '--quota'), { all: 400000, by: { [S46]: 1000000 } });
  assert.deepEqual(perModel(undefined, '--quota'), { all: null, by: {} });
  for (const bad of ['0', '-5', 'x', `${S46}=`, '=5', `${S46}=abc`]) assert.throws(() => perModel([bad], '--quota'), /--quota takes MODEL=N/, bad);
});

test('the example: Sonnet 4.6 near its quota, throttled below it by max_tokens 32000; output burns 5x', () => {
  const r = analyze(example(), { quota: perModel([`${S46}=1000000`, `${S45}=400000`], 'q'), maxTokens: perModel([`${S46}=32000`], 'm') });
  assert.equal(r.kind, 'aiinfra.hybrid.bedrock-quota');
  assert.equal(r.verdict, 'throttled');
  assert.deepEqual(r.counts, { error: 1, warning: 2, info: 3, note: 0 });
  const [a, b] = r.models;
  assert.equal(a.model, S46, 'busiest first');
  assert.deepEqual([a.minutes, a.requests, a.throttles, a.quotaUse.peakPerMinute, a.quotaUse.peakAt, a.peakUtilization], [10, 521, 9, 851000, '2026-12-23T14:05:00Z', 0.851]);
  assert.equal(a.impliedOutputBurndown, 5, '(EstimatedTPMQuotaUsage - input - cache write) / output');
  assert.deepEqual(a.tokens, { input: 4168000, cacheWrite: 260500, cacheRead: 10420000, output: 312600 });
  assert.deepEqual(a.ttftMs, { p50: 900, p95: 1380 });
  assert.deepEqual(a.reservation, { maxTokens: 32000, peakPerMinute: 2997000, peakAt: '2026-12-23T14:05:00Z', peakUtilization: 2.997 });
  assert.match(find(r, 'reservation-over-quota').advice, /at most 5013 .* averaged 600 output tokens;?/);
  assert.match(find(r, 'throttled').message, /1 of those minutes with estimated use under 80% of the quota/);
  assert.equal(find(r, 'quota-near').model, S46);
  assert.equal(b.peakUtilization, 0.125);
  assert.ok(find(r, 'output-burndown', S45));
  assert.ok(find(r, 'client-errors', S46));
  assert.ok(r.findings.every(f => Object.values(SOURCES).includes(f.source)));
});

test('quota: exceeded, near, ok; --near; the estimate missing; cache writes missing; no quota', () => {
  const base = { Invocations: [10, 10], InputTokenCount: [5000, 5000], OutputTokenCount: [1000, 1000], CacheWriteInputTokenCount: [0, 0], EstimatedTPMQuotaUsage: [10000, 12000] };
  const at = (q, near) => analyze(rows('m', base), { quota: perModel([String(q)], 'q'), nearPct: near });
  assert.equal(find(at(12000), 'quota-exceeded').severity, 'error');
  assert.equal(at(12000).verdict, 'over_quota');
  assert.equal(at(14000).verdict, 'near_quota');
  assert.equal(at(14000, 90).verdict, 'ok', '86% is under a 90% --near');
  assert.equal(at(100000).verdict, 'ok');
  const noEst = analyze(rows('m', { InputTokenCount: [5000], OutputTokenCount: [1000] }), {});
  assert.deepEqual(ids(noEst), ['no-estimate', 'no-quota']);
  assert.equal(noEst.models[0].quotaUse.peakPerMinute, 6000, 'tokens, output 1:1');
  assert.equal(noEst.models[0].impliedOutputBurndown, null);
  const noCw = analyze(rows('m', { InputTokenCount: [5000], OutputTokenCount: [1000], EstimatedTPMQuotaUsage: [15000] }), { quota: perModel(['100000'], 'q') });
  assert.deepEqual(ids(noCw), ['no-cache-write', 'output-burndown']);
  assert.equal(noCw.models[0].impliedOutputBurndown, 10);
  assert.equal(noCw.models[0].tokens.cacheWrite, null);
  assert.equal(analyze(rows('m', { InputTokenCount: [5000], OutputTokenCount: [1000], CacheWriteInputTokenCount: [0], EstimatedTPMQuotaUsage: [6000] }), { quota: perModel(['100000'], 'q') }).findings.length, 0, '1:1 burndown: nothing to say');
  assert.throws(() => analyze([], {}), /no Bedrock runtime metric points/);
  assert.throws(() => analyze(rows('m', base), { nearPct: 0 }), /--near/);
  assert.throws(() => analyze(rows('m', base), { nearPct: 120 }), /--near/);
});

test('throttles and reservations: below the quota, a quota that must grow, input alone over it', () => {
  const s = { Invocations: [100], InvocationThrottles: [5], InputTokenCount: [200000], OutputTokenCount: [300000], CacheWriteInputTokenCount: [0], EstimatedTPMQuotaUsage: [500000] };
  const noMax = analyze(rows('m', s), { quota: perModel(['1000000'], 'q') });
  assert.match(find(noMax, 'throttled').advice, /reservation/);
  assert.equal(find(noMax, 'reservation-over-quota'), undefined, 'no --max-tokens, no reservation check');
  const grow = analyze(rows('m', s), { quota: perModel(['1000000'], 'q'), maxTokens: perModel(['8192'], 'm') });
  assert.match(find(grow, 'reservation-over-quota').advice, /at most 8000 .* averaged 3000 output tokens/);
  const big = analyze(rows('m', { ...s, InputTokenCount: [1200000] }), { quota: perModel(['1000000'], 'q'), maxTokens: perModel(['100'], 'm') });
  assert.match(find(big, 'reservation-over-quota').advice, /input alone fills the quota/);
  const over = analyze(rows('m', { ...s, InvocationThrottles: [0], EstimatedTPMQuotaUsage: [900000] }), { quota: perModel(['1000000'], 'q'), maxTokens: perModel(['16000'], 'm') });
  assert.equal(find(over, 'reservation-over-quota').severity, 'warning', 'over the quota on paper, but nothing was throttled');
  const above = analyze(rows('m', { ...s, EstimatedTPMQuotaUsage: [950000] }), { quota: perModel(['1000000'], 'q') });
  assert.doesNotMatch(find(above, 'throttled').message, /under 80%/);
});

test('a five-minute period is spread over its minutes; TTFT is averaged, not divided', () => {
  const r = analyze(rows('m', { EstimatedTPMQuotaUsage: [500000], InputTokenCount: [100000], OutputTokenCount: [80000], CacheWriteInputTokenCount: [0], TimeToFirstToken: [900] }, 300), { quota: perModel(['200000'], 'q') });
  assert.equal(r.models[0].minutes, 5);
  assert.equal(r.models[0].quotaUse.peakPerMinute, 100000);
  assert.deepEqual(r.models[0].ttftMs, { p50: 900, p95: 900 });
  assert.match(r.scope, /m: a period over a minute is spread evenly/);
});

test('CLI: text, --json, rows, --emit-queries, --fail, usage errors', () => {
  const ex = ['--metrics', EX('bedrock-quota-metrics.json'), '--quota', `${S46}=1000000`, '--quota', `${S45}=400000`, '--max-tokens', `${S46}=32000`];
  const text = cli(ex);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^Bedrock quota headroom: throttled \(1 error, 2 warning, 3 info\) across 2 models/);
  assert.match(text.stdout, /us\.anthropic\.claude-sonnet-4-6-v1 +10 +851000 +1000000 +85% +85% +5x +9 \(1\.7%\) +1380 ms/);
  const json = JSON.parse(cli([...ex, '--json']).stdout);
  assert.equal(json.models[0].reservation.peakPerMinute, 2997000);
  assert.deepEqual(json.skipped, []);
  assert.equal(cli([...ex, '--fail']).status, 3);
  assert.equal(cli(['--metrics', EX('bedrock-quota-metrics.json'), '--fail']).status, 0, 'no quota, no error');
  const csv = write('rows.csv', `t,model,metric,value\n2026-12-23T14:00:00Z,${S46},EstimatedTPMQuotaUsage,900\n2026-12-23T14:00:00Z,${S46},Bogus,1\n`);
  const fromCsv = JSON.parse(cli(['--metrics', csv, '--quota', '1000', '--json']).stdout);
  assert.equal(fromCsv.verdict, 'near_quota');
  assert.equal(fromCsv.skipped.length, 1);
  const jsonl = write('rows.jsonl', `{"t":"2026-12-23T14:00:00Z","model":"${S46}","metric":"EstimatedTPMQuotaUsage","value":5}\n{"t":"2026-12-23T14:01:00Z","model":"${S46}","metric":"EstimatedTPMQuotaUsage","value":7}\n`);
  assert.equal(JSON.parse(cli(['--metrics', jsonl, '--json']).stdout).models[0].minutes, 2);
  const out = path.join(dir, 'q.json');
  const emit = cli(['--emit-queries', out, '--models', `${S46}, ${S45}`]);
  assert.equal(emit.status, 0, emit.stderr);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).length, 20);
  assert.match(emit.stdout, /aws cloudwatch get-metric-data --metric-data-queries file:\/\//);
  const withQ = write('unlabelled.json', { MetricDataResults: [{ Id: 'a', Label: 'EstimatedTPMQuotaUsage', Timestamps: ['2026-12-23T14:00:00Z'], Values: [10] }] });
  const qf = write('q.json', [{ Id: 'a', MetricStat: { Metric: { Namespace: NAMESPACE, MetricName: 'EstimatedTPMQuotaUsage', Dimensions: [{ Name: 'ModelId', Value: S46 }] }, Period: 60, Stat: 'Sum' } }]);
  assert.equal(JSON.parse(cli(['--metrics', withQ, '--queries', qf, '--json']).stdout).models[0].model, S46);
  assert.match(cli(['--help']).stdout, /bedrock-quota: Amazon Bedrock/);
  for (const [args, re] of [[[], /--metrics is required/], [['--metrics', withQ], /no Bedrock runtime metric points/], [['--metrics', EX('bedrock-quota-metrics.json'), '--quota', 'lots'], /--quota takes/],
    [['--metrics', EX('bedrock-quota-metrics.json'), '--near', 'x'], /--near takes/], [['--emit-queries', out], /--models needs/], [['--emit-queries', out, '--models', S46, '--period', '45'], /--period/]]) {
    const r = cli(args);
    assert.equal(r.status, 1, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, new RegExp(`^hybrid bedrock-quota: .*${re.source}`));
  }
  const top = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'hybrid.mjs'), '--help'], { encoding: 'utf8' });
  assert.match(top.stdout, /aiinfra hybrid bedrock-quota --metrics FILE/);
  assert.match(top.stdout, /aiinfra hybrid dynamo .*\n.*\n {2}aiinfra hybrid bedrock-quota/, 'listed with the other commands, before the closing line');
});
