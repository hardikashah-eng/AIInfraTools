// The current findings as metrics: OTLP/JSON and Datadog v2 series payloads, from records and from the CLI on real
// command output (fleetops qos on the example fleet).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore } from '../src/store.mjs';
import { currentFindings, toOtlp, toDatadog, ddTag, parseTags, writeFindingsMetrics, DD_MAX_BYTES } from '../src/findings-metrics.mjs';
import { otlpMetricsToSeries } from '../src/ingest.mjs';
import { loadExample } from '../src/query/example.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), FLEETOPS = path.join(here, '..', 'tools', 'fleetops.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fo-fm-'));
const T = 1797811200; // 2026-12-21T00:00:00Z
const f = (t, command, severity, type, id) => ({ t, command, severity, entity: { type, id }, title: `${severity} on ${id}`, evidence: [], source: 'findings' });

function store() {
  const s = new DataStore(tmp());
  s.append('finding', [
    // fleetops qos: an older run with three findings, the latest with one
    f(T - 7200, 'fleetops qos', 'high', 'pool', 'chat'), f(T - 7200, 'fleetops qos', 'high', 'pool', 'code'), f(T - 7200, 'fleetops qos', 'warning', 'pool', 'chat'),
    f(T - 600, 'fleetops qos', 'high', 'pool', 'code'),
    f(T - 300, 'fleetops dra', 'critical', 'claim', 'ns/a'),
    // two days old: outside the default 24 h window
    f(T - 2 * 86400, 'aiinfra inference keys', 'high', 'key', 'k1'),
  ]);
  return s;
}

test('each command\'s latest run counts; series seen earlier in the window report 0; old runs fall out', () => {
  const c = currentFindings(store(), { at: T });
  assert.equal(c.from, T - 86400);
  assert.deepEqual(c.rows, [
    { command: 'fleetops dra', severity: 'critical', entityType: 'claim', value: 1 },
    { command: 'fleetops qos', severity: 'high', entityType: 'pool', value: 1 },
    { command: 'fleetops qos', severity: 'warning', entityType: 'pool', value: 0 },
  ]);
  assert.deepEqual(c.runs, [{ command: 'fleetops dra', t: T - 300, age: 300 }, { command: 'fleetops qos', t: T - 600, age: 600 }]);
  assert.equal(c.findings, 2);
  assert.equal(currentFindings(store(), { at: T, maxAgeS: 3 * 86400 }).runs.length, 3, 'a wider window keeps the keys run');
  assert.equal(currentFindings(store(), { at: T - 1000 }).rows.find(r => r.command === 'fleetops qos' && r.severity === 'high').value, 2, 'as of an earlier time');
});

test('per entity: one series per entity id, cleared ones at 0', () => {
  const c = currentFindings(store(), { at: T, perEntity: true });
  const qos = c.rows.filter(r => r.command === 'fleetops qos').map(r => [r.severity, r.entityId, r.value]);
  assert.deepEqual(qos, [['high', 'chat', 0], ['high', 'code', 1], ['warning', 'chat', 0]]);
});

test('OTLP/JSON: gauges with 64-bit integers as strings, lowerCamelCase keys, and fleetops\' own OTLP reader takes it', () => {
  const c = currentFindings(store(), { at: T });
  const body = toOtlp(c, { at: T, tags: [['deployment.environment.name', 'prod']] });
  const [count, age] = body.resourceMetrics[0].scopeMetrics[0].metrics;
  assert.equal(count.name, 'aiinfra.finding.count');
  assert.equal(count.unit, '{finding}');
  assert.equal(age.unit, 's');
  const p = count.gauge.dataPoints[0];
  assert.equal(p.timeUnixNano, '1797811200000000000');
  assert.equal(p.asInt, '1');
  assert.deepEqual(Object.keys(p), ['timeUnixNano', 'asInt', 'attributes']);
  assert.doesNotMatch(JSON.stringify(body), /"[a-z]+_[a-z_]+"\s*:/, 'no snake_case keys');
  const series = otlpMetricsToSeries(body);
  assert.equal(series.length, c.rows.length + c.runs.length);
  const qos = series.find(s => s.labels.__name__ === 'aiinfra.finding.count' && s.labels['aiinfra.finding.command'] === 'fleetops qos' && s.labels['aiinfra.finding.severity'] === 'high');
  assert.equal(qos.samples[0].v, 1);
  assert.equal(qos.samples[0].t, T);
  assert.equal(qos.labels['service.name'], 'fleetops');
  assert.equal(qos.labels['deployment.environment.name'], 'prod');
});

test('Datadog: gauge type 3, normalized key:value tags, payloads under 512000 bytes', () => {
  const [p] = toDatadog(currentFindings(store(), { at: T }), { at: T, tags: parseTags('env:Prod West,team:infra') });
  const s = p.series.find(x => x.metric === 'aiinfra.finding.count' && x.tags.includes('severity:critical'));
  assert.equal(s.type, 3);
  assert.deepEqual(s.points, [{ timestamp: T, value: 1 }]);
  assert.deepEqual(s.tags, ['source:fleetops', 'env:prod_west', 'team:infra', 'command:fleetops_dra', 'severity:critical', 'entity_type:claim']);
  assert.ok(p.series.some(x => x.metric === 'aiinfra.finding.run.age' && x.points[0].value === 600 && x.tags.includes('command:fleetops_qos')));
  // many entities: split into several payloads, each under the limit, none lost
  const big = new DataStore(tmp());
  big.append('finding', Array.from({ length: 6000 }, (_, i) => f(T - 60, 'fleetops impact', 'high', 'gpu', `node-${String(i).padStart(5, '0')}-with-a-long-name/${i % 8}`)));
  const cur = currentFindings(big, { at: T, perEntity: true }), payloads = toDatadog(cur, { at: T });
  assert.ok(payloads.length > 1);
  for (const x of payloads) assert.ok(JSON.stringify(x).length <= DD_MAX_BYTES, JSON.stringify(x).length);
  assert.equal(payloads.reduce((n, x) => n + x.series.length, 0), cur.rows.length + cur.runs.length);
});

test('tags: Datadog\'s rules, and --tags parsing', () => {
  assert.equal(ddTag('command', 'aiinfra inference vllm-preflight'), 'command:aiinfra_inference_vllm-preflight');
  assert.equal(ddTag('entity_id', 'ns/claim a,b'), 'entity_id:ns/claim_a_b');
  assert.equal(ddTag('entity_id', 'x'.repeat(300)).length, 200);
  assert.equal(ddTag('k', '__v  '), 'k:_v');
  assert.deepEqual(parseTags('a:b, c:d:e'), [['a', 'b'], ['c', 'd:e']]);
  assert.deepEqual(parseTags(undefined), []);
  assert.throws(() => parseTags('env'), /key:value/);
  assert.throws(() => parseTags(':x'), /key:value/);
});

test('Datadog warns when --at is outside what it accepts; an empty window says how to fill it', () => {
  const dir = tmp(), s = store();
  const r = writeFindingsMetrics(s, path.join(dir, 'dd.jsonl'), { format: 'datadog', at: T, now: T + 7200 });
  assert.match(r.warnings.join(' '), /1 hour old/);
  assert.equal(writeFindingsMetrics(s, path.join(dir, 'dd.jsonl'), { format: 'datadog', at: T, now: T + 60 }).warnings.length, 0);
  const e = writeFindingsMetrics(new DataStore(tmp()), path.join(dir, 'o.json'), { format: 'otel-metrics', at: T, now: T });
  assert.equal(e.series, 0);
  assert.match(e.warnings[0], /data import findings/);
  assert.throws(() => writeFindingsMetrics(s, path.join(dir, 'x'), { format: 'csv', at: T }), /otel-metrics \| datadog/);
});

test('CLI: real fleetops qos output on the example fleet → import findings → both exports', () => {
  const dir = tmp(), out = tmp();
  loadExample(new DataStore(dir));
  const run = args => { const r = spawnSync(process.execPath, [FLEETOPS, ...args, '--store', dir, '--json'], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr + r.stdout); return JSON.parse(r.stdout); };
  const q = run(['qos', '--to', '2026-12-01T04:00:00Z']);
  fs.writeFileSync(path.join(out, 'qos.json'), JSON.stringify(q));
  fs.utimesSync(path.join(out, 'qos.json'), new Date('2026-12-01T04:00:00Z'), new Date('2026-12-01T04:00:00Z'));
  run(['data', 'import', 'findings', path.join(out, 'qos.json')]);
  const at = '2026-12-01T05:00:00Z';
  const o = run(['data', 'export', 'otel-metrics', '--out', path.join(out, 'f.otlp.json'), '--at', at]).exported;
  assert.ok(o.commands >= 1 && o.findings >= q.qos.findings.length, 'the example fleet carries findings of its own too');
  const body = JSON.parse(fs.readFileSync(path.join(out, 'f.otlp.json'), 'utf8'));
  const qos = otlpMetricsToSeries(body).filter(s => s.labels.__name__ === 'aiinfra.finding.count' && s.labels['aiinfra.finding.command'] === 'fleetops qos');
  assert.equal(qos.reduce((n, s) => n + s.samples[0].v, 0), q.qos.findings.length);
  const d = run(['data', 'export', 'datadog', '--out', path.join(out, 'dd.jsonl'), '--at', at, '--tags', 'cluster:example']).exported;
  assert.equal(d.payloads, 1);
  assert.match(d.warnings.join(' '), /1 hour old/, 'the example fleet is in the past');
  const [p] = fs.readFileSync(path.join(out, 'dd.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(p.series.every(s => s.tags.includes('cluster:example') && s.tags.includes('source:fleetops')));
  assert.ok(p.series.some(s => s.metric === 'aiinfra.finding.count' && s.tags.includes('command:fleetops_qos') && s.points[0].value > 0));
  const bad = spawnSync(process.execPath, [FLEETOPS, 'data', 'export', 'datadog', '--store', dir, '--out', path.join(out, 'x'), '--max-age', 'soon'], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--max-age/);
});
