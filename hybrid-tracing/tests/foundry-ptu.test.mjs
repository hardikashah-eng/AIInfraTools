// aiinfra hybrid foundry-ptu: Azure OpenAI (Microsoft Foundry) provisioned deployments from Azure Monitor metrics. The
// example responses are synthetic, shaped as the Azure Monitor Metrics API returns them; metric and dimension names,
// the 429-at-100% behaviour and the spillover rules follow Microsoft's monitoring reference, provisioned throughput and
// spillover pages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fromAzureMonitor, fromRows, readDeployments, analyze, durationSec, isProvisioned, isStandard, SOURCES, DEFAULTS } from '../src/foundry-ptu.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EX = f => path.join(ROOT, 'examples', f);
const cli = (args, opts = {}) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'hybrid.mjs'), 'foundry-ptu', ...args], { encoding: 'utf8', ...opts });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foundry-ptu-'));
const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, typeof text === 'string' ? text : JSON.stringify(text)); return f; };
const load = f => JSON.parse(fs.readFileSync(EX(f), 'utf8'));
const example = () => fromAzureMonitor([load('foundry-ptu-utilization.json'), load('foundry-ptu-requests.json')]);
const deps = () => readDeployments(load('foundry-ptu-deployments.json'));
const find = (r, id, dep) => r.findings.find(f => f.id === id && (!dep || f.deployment === dep));
const ids = r => r.findings.map(f => f.id).sort();
const T0 = Date.parse('2026-12-30T14:00:00Z') / 1000;

// an Azure Monitor response for one metric: series [{ dims: { ModelDeploymentName: … }, data: [{ … }] }]
const page = (metric, series, interval = 'PT1M') => ({ interval, value: [{ name: { value: metric, localizedValue: metric }, timeseries: series.map(s => ({ metadatavalues: Object.entries(s.dims).map(([k, v]) => ({ name: { value: k, localizedValue: k }, value: v })), data: s.data })) }] });
const minutes = (vals, key) => vals.map((v, i) => ({ timeStamp: new Date((T0 + i * 60) * 1000).toISOString(), [key]: v }));
const util = (dep, vals, key = 'maximum', metric = 'AzureOpenAIProvisionedManagedUtilizationV2') => page(metric, [{ dims: { ModelDeploymentName: dep }, data: minutes(vals, key) }]);
const reqs = (dep, status, spill, vals) => page('AzureOpenAIRequests', [{ dims: { ModelDeploymentName: dep, StatusCode: status, IsSpillover: spill }, data: minutes(vals, 'total') }]);
const run = (pages, o = {}) => analyze(fromAzureMonitor(pages), o);
const depList = list => readDeployments(list.map(([name, sku, capacity, model, version, spill]) => ({ name, sku: { name: sku, capacity }, properties: { model: { name: model, version }, ...(spill ? { spilloverDeploymentName: spill } : {}) } })));

test('durationSec reads the intervals Azure Monitor writes', () => {
  assert.equal(durationSec('PT1M'), 60);
  assert.equal(durationSec('PT5M'), 300);
  assert.equal(durationSec('PT1H'), 3600);
  assert.equal(durationSec('P1D'), 86400);
  assert.equal(durationSec('PT1H30M'), 5400);
  assert.equal(durationSec('P'), null);
  assert.equal(durationSec('1m'), null);
  assert.equal(durationSec(undefined), null);
});

test('SKUs: provisioned and standard deployment types', () => {
  for (const s of ['ProvisionedManaged', 'GlobalProvisionedManaged', 'DataZoneProvisionedManaged']) assert.ok(isProvisioned(s), s);
  for (const s of ['Standard', 'GlobalStandard', 'DataZoneStandard', 'globalstandard']) { assert.ok(isStandard(s), s); assert.ok(!isProvisioned(s), s); }
  for (const s of ['GlobalBatch', 'DeveloperTier', null]) assert.ok(!isStandard(s), String(s));
});

test('fromAzureMonitor: lowercase dimension names, Maximum before Average, Total for requests', () => {
  const r = example();
  assert.deepEqual(r.skipped, []);
  assert.deepEqual(r.legacy, []);
  assert.deepEqual(r.seriesCount, { AzureOpenAIProvisionedManagedUtilizationV2: 3, AzureOpenAIRequests: 7 });
  const u = r.points.find(p => p.kind === 'util' && p.deployment === 'gpt-4.1-ptum');
  assert.equal(u.stat, 'Maximum');
  assert.equal(u.interval, 60);
  const q = r.points.find(p => p.kind === 'requests' && p.deployment === 'gpt-4.1-paygo' && p.spill === true);
  assert.equal(q.status, '200');
  const avg = fromAzureMonitor(util('d', [40, 50], 'average')).points;
  assert.deepEqual(avg.map(p => [p.value, p.stat]), [[40, 'Average'], [50, 'Average']]);
});

test('fromAzureMonitor: what it skips and why', () => {
  const r = fromAzureMonitor([
    page('AzureOpenAIRequests', [{ dims: { StatusCode: '200' }, data: minutes([5], 'total') }]),
    page('AzureOpenAIRequests', [{ dims: { ModelDeploymentName: 'x' }, data: minutes([5, null], 'total') }]),
    page('ProcessedPromptTokens', [{ dims: { ModelDeploymentName: 'x' }, data: minutes([5], 'total') }]),
    page('ClientErrors', []), page('Latency', []),
    { value: [null, { name: 'AzureOpenAIRequests', timeseries: [{ metadatavalues: [{ name: 'ModelDeploymentName', value: 'y' }], data: [{ timeStamp: 'not a time', total: 1 }, null] }] }] },
    { nothing: true }, 'text',
  ]);
  assert.match(r.skipped[0], /not split by ModelDeploymentName/);
  assert.match(r.skipped[1], /AzureOpenAIRequests x: not split by StatusCode/);
  assert.match(r.skipped[2], /ProcessedPromptTokens: not a metric this reads/);
  assert.deepEqual(r.legacy, ['ClientErrors', 'Latency']);
  assert.equal(r.points.length, 1, 'only the point with a value and a time');
  assert.equal(r.points[0].status, null);
});

test('fromRows: rows from any export', () => {
  const r = fromRows([
    { t: '2026-12-30T14:00:00Z', deployment: 'p', metric: 'AzureOpenAIProvisionedManagedUtilizationV2', value: 97 },
    { timestamp: T0 + 60, ModelDeploymentName: 'p', metric: 'AzureOpenAIRequests', value: 3, statusCode: 429, isSpillover: 'false' },
    { t: T0, deployment: 'p', metric: 'TotalErrors', value: 1 },
    { t: T0, deployment: 'p', metric: 'GeneratedTokens', value: 1 }, 'junk',
  ]);
  assert.equal(r.points.length, 2);
  assert.deepEqual([r.points[1].status, r.points[1].spill, r.points[1].kind], ['429', false, 'requests']);
  assert.deepEqual(r.legacy, ['TotalErrors']);
  assert.equal(r.skipped.length, 1);
  assert.match(r.skipped[0], /row 4/);
});

test('readDeployments: the az list, a { value } page, spillover at either level; anything else is refused', () => {
  const d = deps();
  assert.deepEqual(d.get('gpt-4.1-ptum'), { name: 'gpt-4.1-ptum', sku: 'GlobalProvisionedManaged', capacity: 100, model: 'gpt-4.1', version: '2025-04-14', spillover: 'gpt-4.1-paygo' });
  assert.equal(d.get('o4-mini-ptu').spillover, null);
  const v = readDeployments({ value: [{ name: 'a', sku: { name: 'ProvisionedManaged' }, spilloverDeploymentName: 'b' }, { sku: {} }, null] });
  assert.equal(v.size, 1);
  assert.deepEqual([v.get('a').spillover, v.get('a').capacity, v.get('a').model], ['b', null, null]);
  assert.throws(() => readDeployments({ deployments: [] }), /--deployments takes the deployment list/);
});

test('the example: 429s with no spillover, overflow seen only on the standard deployment, idle PTUs', () => {
  const r = analyze(example(), { deployments: deps() });
  assert.equal(r.kind, 'aiinfra.hybrid.foundry-ptu');
  assert.equal(r.verdict, 'throttled');
  assert.deepEqual(r.counts, { error: 1, warning: 4, info: 1, note: 0 });
  assert.deepEqual(ids(r), ['ptu-idle', 'ptu-saturated', 'ptu-saturated', 'spillover-failed', 'spillover-hidden', 'throttled-no-spillover']);
  assert.equal(r.findings[0].id, 'throttled-no-spillover', 'errors first');
  assert.deepEqual(r.totals, { deployments: 4, provisioned: 3, throttled: 132, spilled: 324 });
  const ptum = r.deployments.find(d => d.deployment === 'gpt-4.1-ptum');
  assert.equal(ptum.utilization.minutesAt100, 8);
  assert.equal(ptum.utilization.peak, 104);
  assert.equal(ptum.utilization.metric, 'AzureOpenAIProvisionedManagedUtilizationV2');
  assert.equal(ptum.requests.throttled, 0, 'the PTU deployment records no 429 for what it spilled');
  assert.equal(ptum.spilloverTo, 'gpt-4.1-paygo');
  const paygo = r.deployments.find(d => d.deployment === 'gpt-4.1-paygo');
  assert.deepEqual(paygo.spilloverFrom, ['gpt-4.1-ptum']);
  assert.equal(paygo.requests.spilledIn, 324);
  assert.equal(paygo.requests.spilledInFailed, 8);
  assert.deepEqual(paygo.requests.spilledInFailedCodes, { 429: 8 });
  assert.equal(paygo.provisioned, false);
  assert.match(find(r, 'spillover-hidden').message, /324 requests arrived here as spillover \(IsSpillover = True\) from gpt-4\.1-ptum/);
  assert.match(find(r, 'throttled-no-spillover').message, /132 requests got 429 \(1\.81%, in 6 minutes\)/);
  assert.match(find(r, 'ptu-idle').message, /p95 is 12\.2% .* on 200 PTUs/);
  assert.equal(find(r, 'ptu-saturated', 'o4-mini-ptu').source, SOURCES.provisioned);
  assert.equal(r.deployments[0].deployment, 'gpt-4.1-ptum', 'sorted by peak utilization');
});

test('without the deployment list: 429s are a warning, spillover has no named source', () => {
  const r = analyze(example());
  assert.equal(r.verdict, 'throttled');
  assert.equal(find(r, 'throttled', 'o4-mini-ptu').severity, 'warning');
  assert.match(find(r, 'throttled').advice, /Give --deployments/);
  assert.match(find(r, 'spillover-hidden').message, /the provisioned deployment's own AzureOpenAIRequests/);
  assert.match(find(r, 'spillover-hidden').advice, /Give --deployments/);
  assert.ok(!find(r, 'ptu-idle', 'gpt-4.1-paygo'));
  assert.match(r.scope, /no --deployments/);
});

test('spillover configuration against the prerequisites: missing, not standard, another model or version', () => {
  const data = [util('p1', [50]), util('p2', [50]), util('p3', [50])];
  const r = run(data, { deployments: depList([
    ['p1', 'GlobalProvisionedManaged', 10, 'gpt-4.1', '2025-04-14', 'gone'],
    ['p2', 'ProvisionedManaged', 10, 'gpt-4.1', '2025-04-14', 'p3'],
    ['p3', 'GlobalProvisionedManaged', 10, 'gpt-4.1', '2025-04-14', 's1'],
    ['s1', 'GlobalStandard', 10, 'gpt-4o', '2025-04-14'],
  ]) });
  assert.equal(r.verdict, 'misconfigured');
  assert.equal(find(r, 'spillover-target-missing', 'p1').severity, 'error');
  assert.match(find(r, 'spillover-target-not-standard', 'p2').message, /p3 is GlobalProvisionedManaged/);
  assert.match(find(r, 'spillover-model-mismatch', 'p3').message, /s1 runs gpt-4o 2025-04-14 and this deployment runs gpt-4\.1 2025-04-14/);
  const v = run([util('p', [50])], { deployments: depList([['p', 'ProvisionedManaged', 10, 'gpt-4.1', '2025-04-14', 's'], ['s', 'Standard', 1, 'gpt-4.1', '2024-11-20']]) });
  assert.ok(find(v, 'spillover-model-mismatch'), 'a different version is a mismatch too');
  const ok = run([util('p', [50])], { deployments: depList([['p', 'ProvisionedManaged', 10, 'gpt-4.1', null, 's'], ['s', 'Standard', 1, 'gpt-4.1', '2024-11-20']]) });
  assert.ok(!find(ok, 'spillover-model-mismatch'), 'an unknown version is not a mismatch');
  assert.equal(ok.verdict, 'ok');
});

test('spillover-off: global and data zone PTU deployments with no spillover and no 429s; plain provisioned is left alone', () => {
  const r = run([util('g', [10]), util('pm', [10])], { deployments: depList([['g', 'GlobalProvisionedManaged', 15], ['pm', 'ProvisionedManaged', 15]]) });
  assert.equal(find(r, 'spillover-off', 'g').severity, 'info');
  assert.ok(!find(r, 'spillover-off', 'pm'));
});

test('throttled although spillover is set is a warning naming the target', () => {
  const r = run([util('p', [100]), reqs('p', '429', 'False', [3])], { deployments: depList([['p', 'GlobalProvisionedManaged', 15, 'm', '1', 's'], ['s', 'GlobalStandard', 1, 'm', '1']]) });
  const f = find(r, 'throttled', 'p');
  assert.equal(f.severity, 'warning');
  assert.match(f.message, /although spilloverDeploymentName is s/);
  assert.equal(f.source, SOURCES.spillover);
});

test('utilization: near 100%, the deprecated V1 metric, Average exports, no data at all', () => {
  const near = run([util('p', [50, 92, 95, 60])]);
  assert.equal(near.verdict, 'near_capacity');
  assert.match(find(near, 'ptu-near').message, /95% at .* \(2 minutes at 90% or more\)/);
  assert.ok(!find(run([util('p', [50, 92])], { nearPct: 95 }), 'ptu-near'), '--near moves the line');
  const v1 = run([util('p', [70], 'maximum', 'AzureOpenAIProvisionedManagedUtilization')]);
  assert.ok(find(v1, 'deprecated-utilization-metric'));
  assert.equal(v1.deployments[0].utilization.metric, 'AzureOpenAIProvisionedManagedUtilization');
  const both = run([util('p', [70], 'maximum', 'AzureOpenAIProvisionedManagedUtilization'), util('p', [40])]);
  assert.equal(both.deployments[0].utilization.peak, 40, 'V2 wins when both are there');
  assert.ok(!find(both, 'deprecated-utilization-metric'));
  assert.ok(find(run([util('p', [70], 'average')]), 'average-utilization'));
  const none = run([reqs('s', '200', 'False', [1])], { deployments: depList([['p', 'ProvisionedManaged', 100, 'm', '1'], ['s', 'Standard', 1, 'm', '1']]) });
  assert.match(find(none, 'no-utilization', 'p').message, /A ProvisionedManaged deployment with no utilization points/);
  assert.ok(!none.deployments.find(d => d.deployment === 's').provisioned);
});

test('two series for one deployment (a StreamType split): the higher one each minute', () => {
  const r = run([page('AzureOpenAIProvisionedManagedUtilizationV2', [{ dims: { ModelDeploymentName: 'p', StreamType: 'Streaming' }, data: minutes([30, 80], 'maximum') }, { dims: { ModelDeploymentName: 'p', StreamType: 'Non Streaming' }, data: minutes([60, 20], 'maximum') }])]);
  assert.equal(r.deployments[0].utilization.samples, 2);
  assert.equal(r.deployments[0].utilization.mean, 70);
});

test('idle PTUs need an hour of data and a p95 under --idle', () => {
  const low = Array.from({ length: 60 }, () => 10);
  assert.ok(find(run([util('p', low)]), 'ptu-idle'));
  assert.ok(!find(run([util('p', low.slice(1))]), 'ptu-idle'), 'under an hour');
  assert.ok(!find(run([util('p', low)], { idlePct: 5 }), 'ptu-idle'));
  const r = run([util('p', [10, 10], 'maximum')].map(x => ({ ...x, interval: 'PT1H' })));
  assert.ok(find(r, 'ptu-idle'), 'two hourly points are two hours');
  assert.equal(r.deployments[0].utilization.intervalMinutes, 60);
});

test('time at 100% counts the interval, not the points', () => {
  const r = run([{ ...util('p', [100, 50, 101]), interval: 'PT5M' }]);
  assert.equal(r.deployments[0].utilization.minutesAt100, 10);
  assert.equal(r.deployments[0].utilization.to, '2026-12-30T14:07:00Z');
});

test('input notes: legacy metrics, exactly ten series, requests with no StatusCode', () => {
  const ten = page('AzureOpenAIRequests', Array.from({ length: 10 }, (_, i) => ({ dims: { ModelDeploymentName: `d${i}`, StatusCode: '200' }, data: minutes([1], 'total') })));
  const r = analyze({ ...fromAzureMonitor([ten, page('BlockedCalls', [])]) });
  assert.match(find(r, 'legacy-metric').message, /BlockedCalls in the input/);
  assert.match(find(r, 'maybe-top-10').message, /exactly 10 series/);
  const ns = run([util('p', [50]), page('AzureOpenAIRequests', [{ dims: { ModelDeploymentName: 'p' }, data: minutes([4], 'total') }])]);
  assert.ok(find(ns, 'no-status-split', 'p'));
  assert.equal(ns.deployments[0].requests.unknownStatus, 4);
});

test('bad input and options are refused', () => {
  assert.throws(() => analyze({ points: [] }), /no Azure OpenAI metric points/);
  const pts = fromAzureMonitor(util('p', [1]));
  assert.throws(() => analyze(pts, { nearPct: 0 }), /--near/);
  assert.throws(() => analyze(pts, { nearPct: 101 }), /--near/);
  assert.throws(() => analyze(pts, { idlePct: 100 }), /--idle/);
  assert.throws(() => analyze(pts, { idlePct: NaN }), /--idle/);
  assert.equal(DEFAULTS.nearPct, 90);
});

test('CLI: the example in text and JSON, --fail, --help, and its errors', () => {
  const args = ['--metrics', EX('foundry-ptu-utilization.json'), '--metrics', EX('foundry-ptu-requests.json'), '--deployments', EX('foundry-ptu-deployments.json')];
  const text = cli(args);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^Foundry provisioned throughput: throttled \(1 error, 4 warning, 1 info\) across 4 deployments; 132 429s on provisioned deployments, 324 spilled requests/);
  assert.match(text.stdout, /gpt-4\.1-ptum\s+GlobalProvisionedManaged\s+100\s+104%/);
  assert.match(text.stdout, /error {3}throttled-no-spillover {2}o4-mini-ptu/);
  const json = JSON.parse(cli([...args, '--json']).stdout);
  assert.equal(json.verdict, 'throttled');
  assert.deepEqual(json.skipped, []);
  assert.equal(cli([...args, '--fail']).status, 3);
  assert.equal(cli(['--metrics', EX('foundry-ptu-utilization.json'), '--fail']).status, 0, 'no error finding without the deployment list');
  const help = cli(['--help']);
  assert.match(help.stdout, /aiinfra hybrid foundry-ptu --metrics FILE/);
  assert.match(help.stdout, /docs\/FOUNDRY-PTU\.md/);
  const none = cli([]);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /^hybrid foundry-ptu: --metrics is required/);
  const near = cli(['--metrics', EX('foundry-ptu-utilization.json'), '--near', 'x']);
  assert.equal(near.status, 1);
  assert.match(near.stderr, /--near takes a percent \(got x\)/);
  assert.match(cli(['--metrics', EX('foundry-ptu-utilization.json'), '--idle', ' ']).stderr, /--idle takes a percent/);
  assert.match(cli(['--metrics', EX('foundry-ptu-utilization.json'), '--deployments', write('bad.json', { x: 1 })]).stderr, /--deployments takes the deployment list/);
});

test('CLI: JSON lines rows and a BOM; skipped rows are listed', () => {
  const f = write('rows.jsonl', '\ufeff' + [
    { t: '2026-12-30T14:00:00Z', deployment: 'p', metric: 'AzureOpenAIProvisionedManagedUtilizationV2', value: 100 },
    { t: '2026-12-30T14:00:00Z', deployment: 'p', metric: 'AzureOpenAIRequests', value: 2, statusCode: '429' },
    { t: '2026-12-30T14:00:00Z', metric: 'AzureOpenAIRequests', value: 2 },
  ].map(x => JSON.stringify(x)).join('\n') + '\n');
  const r = cli(['--metrics', f]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ptu-saturated/);
  assert.match(r.stdout, /Skipped 1 series or rows: .*row 3/);
  const arr = write('rows.json', [{ t: T0, deployment: 'p', metric: 'AzureOpenAIProvisionedManagedUtilizationV2', value: 20 }]);
  assert.equal(JSON.parse(cli(['--metrics', arr, '--json']).stdout).verdict, 'ok');
});
