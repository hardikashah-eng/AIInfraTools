// gpu-health metrics-lint, rule metric-type: a function for one metric type on a series the scrape declares the other.
// Fixtures are synthetic; the NVLink field and its types are illustrative (dcgm-exporter's notes for #658 name none).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extract } from '../src/promql.mjs';
import { metricsLint, metricsLintText, parseScrape, typeIn, CUMULATIVE_NAME } from '../src/metrics-lint.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FX = path.join(ROOT, 'tests', 'fixtures', 'metrics-lint');
const fx = f => ({ file: path.join(FX, f), text: fs.readFileSync(path.join(FX, f), 'utf8') });
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'gpu-health.mjs'), 'metrics-lint', ...args], { encoding: 'utf8' });
const rules = (expr, scrapeText) => metricsLint({ files: [{ file: 'r.yaml', text: `groups:\n  - name: g\n    rules:\n      - record: r:x\n        expr: ${expr}\n` }], scrapes: [{ file: 's.prom', text: scrapeText }] })
  .findings.filter(f => f.rule === 'metric-type');
const G = '# TYPE x gauge\nx 1\n', C = '# TYPE x counter\nx 1\n';

test('extract names the innermost function a metric is read by', () => {
  const fns = e => extract(e).metrics.map(m => [m.name, m.fn]);
  assert.deepEqual(fns('sum by (gpu) (rate(a[5m]))'), [['a', 'rate']]);
  assert.deepEqual(fns('rate(a[5m]) / b'), [['a', 'rate'], ['b', null]]);
  assert.deepEqual(fns('histogram_quantile(0.9, sum by (le) (rate(a_bucket[5m])))'), [['a_bucket', 'rate']]);
  assert.deepEqual(fns('max_over_time(deriv(a[5m])[1h:])'), [['a', 'deriv']]);
  assert.deepEqual(fns('rate((a)[5m])'), [['a', 'rate']]);
  assert.deepEqual(fns('a{__name__="b"}'), [['a', null], ['b', null]]);
  assert.deepEqual(fns('sum by (x) (a)'), [['a', null]], 'an aggregation written with by () before its argument is not a function frame: no type-specific function either');
});

test('the type a scrape declares: the family, x_total of a counter x, counter and gauge only', () => {
  const s = parseScrape('# TYPE a gauge\n# TYPE b counter\n# TYPE c_total counter\n# TYPE h histogram\n# HELP u no type\n', 's');
  assert.deepEqual(['a', 'b', 'b_total', 'c_total', 'h', 'h_bucket', 'u', 'zz'].map(n => typeIn(s, n)), ['gauge', 'counter', 'counter', 'counter', null, null, null, null]);
  assert.ok(['ecc_total', 'gpu_afid_errors', 'DCGM_FI_DEV_PCIE_REPLAY_COUNTER', 'gpu_violation_soc_thermal_residency_accumulated', 'x_count'].every(n => CUMULATIVE_NAME.test(n)));
  assert.ok(!['DCGM_FI_DEV_GPU_TEMP', 'gpu_power_usage', 'DCGM_FI_PROF_NVLINK_TX_BYTES_PER_SECOND'].some(n => CUMULATIVE_NAME.test(n)));
});

test('counter functions on a gauge are info, gauge functions on a counter a warning; the right type is clean', () => {
  for (const fn of ['rate', 'irate', 'increase', 'resets']) {
    const f = rules(`${fn}(x[5m])`, G);
    assert.equal(f.length, 1, fn);
    assert.equal(f[0].severity, 'info');
    assert.match(f[0].message, new RegExp(`${fn}\\(\\) is for counters, and the scrape \\(s\\.prom\\) declares x a gauge`));
    assert.match(f[0].message, /only ever grows/);
    assert.equal(f[0].source, 'https://prometheus.io/docs/prometheus/latest/querying/functions/');
    assert.equal(rules(`${fn}(x[5m])`, C).length, 0);
  }
  for (const fn of ['delta', 'idelta', 'deriv']) {
    const f = rules(`${fn}(x[5m])`, C);
    assert.equal(f[0].severity, 'warning', fn);
    assert.match(f[0].suggestion, fn === 'deriv' ? /use rate\(\)/ : /use increase\(\)/);
    assert.equal(rules(`${fn}(x[5m])`, G).length, 0);
  }
  assert.match(rules('predict_linear(x[30m], 3600)', C)[0].message, /large negative slope/);
  assert.equal(rules('rate(x_total[5m])', C).length, 0, 'x_total of counter x');
  assert.equal(rules('rate(x[5m])', '# TYPE x untyped\nx 1\n').length, 0, 'untyped: nothing to say');
  assert.equal(rules('rate(y[5m])', G).length, 0, 'a series the scrape does not type');
  assert.equal(rules('sum(x)', G).length + rules('x > 1', C).length, 0, 'no type-specific function');
  assert.equal(rules('increase(gpu_afid_errors[10m])', '# TYPE gpu_afid_errors gauge\ngpu_afid_errors 0\n').length, 0, 'a cumulative count typed gauge is the usual idiom');
  assert.equal(metricsLint({ files: [fx('types-rules.yaml')] }).findings.filter(f => f.rule === 'metric-type').length, 0, 'no scrape, no type: nothing');
});

test('dcgm-exporter NVLink bandwidth as a gauge is an error; scrapes that disagree on a type are a warning', () => {
  const nv = metricsLint({ files: [fx('types-dashboard.json'), fx('types-rules.yaml')], scrapes: [fx('types-dcgm-4.8.3.prom')] });
  const t = nv.findings.filter(f => f.rule === 'metric-type').map(f => [f.where, f.metric, f.severity]);
  assert.deepEqual(t, [
    ['panel "NVLink bandwidth"', 'DCGM_FI_DEV_NVLINK_BANDWIDTH_TOTAL', 'error'],
    ['panel "Energy per hour"', 'DCGM_FI_DEV_TOTAL_ENERGY_CONSUMPTION', 'warning'],
    ['panel "Temperature change"', 'DCGM_FI_DEV_GPU_TEMP', 'info'],
    ['alert NVLinkIdle (group gpu-types)', 'DCGM_FI_DEV_NVLINK_BANDWIDTH_TOTAL', 'error'],
    ['record gpu:energy_slope (group gpu-types)', 'DCGM_FI_DEV_TOTAL_ENERGY_CONSUMPTION', 'warning'],
  ]);
  const e = nv.findings.find(f => f.metric === 'DCGM_FI_DEV_NVLINK_BANDWIDTH_TOTAL');
  assert.match(e.message, /dcgm-exporter 4\.6\.0-4\.8\.3 \(2026-07-15\) moved NVLink bandwidth metrics from counters to gauges \(#658\)/);
  assert.equal(e.source, 'https://docs.nvidia.com/datacenter/dcgm/latest/release-notes/dcgm-exporter.html');
  assert.match(nv.findings.find(f => f.where.startsWith('alert NVLinkIdle')).message, /this alert fires on noise or never/);
  assert.equal(nv.summary.errors, 2);
  const old = metricsLint({ files: [fx('types-dashboard.json')], scrapes: [fx('types-dcgm-4.8.2.prom')] });
  assert.ok(!old.findings.some(f => f.metric === 'DCGM_FI_DEV_NVLINK_BANDWIDTH_TOTAL'), 'a counter before the change reads right');
  const both = metricsLint({ files: [fx('types-dashboard.json')], scrapes: [fx('types-dcgm-4.8.2.prom'), fx('types-dcgm-4.8.3.prom')] });
  assert.match(both.findings.find(f => f.metric === 'DCGM_FI_DEV_NVLINK_BANDWIDTH_TOTAL').message, /scrapes disagree.*types-dcgm-4\.8\.3\.prom declares it a gauge, types-dcgm-4\.8\.2\.prom a counter/);
  assert.match(both.findings.find(f => f.metric === 'DCGM_FI_DEV_NVLINK_BANDWIDTH_TOTAL').suggestion, /split the panel or rule by the exporter's version/);
  const mixed = metricsLint({ files: [{ file: 'r.yaml', text: 'groups:\n  - name: g\n    rules:\n      - record: r:x\n        expr: rate(x[5m])\n' }], scrapes: [{ file: 'a.prom', text: G }, { file: 'b.prom', text: C }] });
  assert.equal(mixed.findings[0].severity, 'warning');
  assert.match(metricsLintText(nv), /ERROR {3}metric-type {5}panel "NVLink bandwidth"/);
});

test('CLI: --fail exits 3 on the NVLink error, --json carries the rule', () => {
  const args = [path.join(FX, 'types-dashboard.json'), path.join(FX, 'types-rules.yaml'), '--scrape', path.join(FX, 'types-dcgm-4.8.3.prom')];
  assert.equal(cli([...args, '--fail']).status, 3);
  const j = JSON.parse(cli([...args, '--json']).stdout);
  assert.equal(j.findings.filter(f => f.rule === 'metric-type').length, 5);
  assert.equal(cli([path.join(FX, 'types-dashboard.json'), '--scrape', path.join(FX, 'types-dcgm-4.8.2.prom'), '--fail']).status, 0, 'warnings and info do not fail');
});
