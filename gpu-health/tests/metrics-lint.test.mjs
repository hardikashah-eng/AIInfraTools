import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extract, tokenize, grafanaQuery } from '../src/promql.mjs';
import { parseYaml, parseYamlDocs } from '../src/yaml.mjs';
import { metricsLint, metricsLintText, loadQueryFile, parseScrape, nearMatch, prefixOf, variantOf, UsageError } from '../src/metrics-lint.mjs';
import { RENAMES, LABEL_RENAMES, UNIT_CHANGES, ADDED, SOURCES } from '../src/metric-renames.mjs';

const FX = fileURLToPath(new URL('./fixtures/metrics-lint/', import.meta.url));
const fx = f => ({ file: path.join(FX, f), text: fs.readFileSync(path.join(FX, f), 'utf8') });
const CLI = fileURLToPath(new URL('../tools/gpu-health.mjs', import.meta.url));
// the CLI's coverage goes to a scratch directory (see change-control.test.mjs)
const ENV = Object.assign({}, process.env, { NODE_V8_COVERAGE: fs.mkdtempSync(path.join(os.tmpdir(), 'gh-ml-cov-')) });
const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', env: ENV });
const names = e => extract(e).metrics.map(m => m.name);
const labels = e => extract(e).labels.map(l => l.name);
const lint = (files, scrapes = []) => metricsLint({ files: files.map((t, i) => (typeof t === 'string' ? { file: `f${i}.json`, text: t } : t)), scrapes: scrapes.map((t, i) => (typeof t === 'string' ? { file: `s${i}.prom`, text: t } : t)) });
const rules = (...exprs) => JSON.stringify({ groups: [{ name: 'g', rules: exprs.map((e, i) => (typeof e === 'string' ? { alert: `A${i}`, expr: e } : e)) }] });
const panel = (...exprs) => JSON.stringify({ panels: exprs.map((e, i) => ({ title: `P${i}`, targets: [{ expr: e }] })) });
const pick = (r, rule, x) => r.findings.filter(f => f.rule === rule && (x == null || f.metric === x || f.label === x));

// ---- PromQL extraction ----------------------------------------------------------------------------------------------

test('extract: function names, aggregations and keywords are not metrics', () => {
  assert.deepEqual(names('sum(rate(vllm:request_success_total[5m])) by (model)'), ['vllm:request_success_total']);
  assert.deepEqual(names('sum by (le) (rate(x_bucket[5m]))'), ['x_bucket']);
  assert.deepEqual(names('sum without (gpu) (DCGM_FI_DEV_GPU_TEMP)'), ['DCGM_FI_DEV_GPU_TEMP']);
  assert.deepEqual(names('a and b or c unless d'), ['a', 'b', 'c', 'd']);
  assert.deepEqual(names('a > bool 3'), ['a']);
  assert.deepEqual(names('histogram_quantile(0.9, sum(rate(h_bucket[1m])) by (le))'), ['h_bucket']);
  assert.deepEqual(names('topk(5, x) + atan2(y, z)'), ['x', 'y', 'z']);
  assert.deepEqual(names('vector(1) + time() + Inf + NaN'), []);
  assert.deepEqual(names('x @ start() - y @ 1609746000'), ['x', 'y']);
});

test('extract: label names in matchers, grouping clauses and label functions; not metrics', () => {
  assert.deepEqual(names('m{job="a", instance=~"b.*", gpu!="0", node!~"x"}'), ['m']);
  assert.deepEqual(labels('m{job="a", instance=~"b.*"}'), ['job', 'instance']);
  assert.deepEqual(labels('sum by (pod, namespace) (m)'), ['pod', 'namespace']);
  assert.deepEqual(labels('a * on(instance) group_left(DCGM_FI_DRIVER_VERSION) b'), ['instance', 'DCGM_FI_DRIVER_VERSION']);
  assert.deepEqual(labels('a / ignoring(gpu) group_right b'), ['gpu']);
  assert.deepEqual(labels('label_replace(m, "dst", "$1", "src", "(.*)")'), ['dst', 'src']);
  assert.deepEqual(labels('label_join(m, "dst", ",", "a", "b")'), ['dst', 'a', 'b']);
  assert.deepEqual(labels('sort_by_label(m, "x")'), ['x']);
  assert.deepEqual(names('count_values("version", build_info)'), ['build_info']);
  assert.deepEqual(extract('m{job="a"}').labels[0].context, 'matcher');
});

test('extract: strings that look like metrics, durations, offsets, subqueries, numbers and comments', () => {
  assert.deepEqual(names('m{job="DCGM_FI_PROF_PCIE_TX_BYTES"}'), ['m']);
  assert.deepEqual(names("label_replace(m, 'a', 'DCGM_FI_PROF_PCIE_TX_BYTES', 'b', '.*')"), ['m']);
  assert.deepEqual(names('m{x=`raw\\d`}'), ['m']);
  assert.deepEqual(names('rate(m[1h30m]) offset 1d'), ['m']);
  assert.deepEqual(names('m offset -5m'), ['m']);
  assert.deepEqual(names('max_over_time(rate(m[5m])[1h:1m])'), ['m']);
  assert.deepEqual(names('m > 0x1F and n > 1.5e3 and o > .5'), ['m', 'n', 'o']);
  assert.deepEqual(names('m # a comment with other_metric\n + n'), ['m', 'n']);
  assert.deepEqual(names('m{a="esc\\"aped"} + n'), ['m', 'n']);
  const t = tokenize('rate(m[5m])');
  assert.deepEqual(t.map(x => x.t), ['id', 'op', 'id', 'op', 'dur', 'op', 'op']);
});

test('extract: Grafana variables are not metrics; a name glued to one is dynamic', () => {
  assert.deepEqual(names('rate(m{node=~"$node"}[$__rate_interval])'), ['m']);
  assert.deepEqual(names('m{gpu=~"${gpu:regex}"} > $threshold'), ['m']);
  assert.deepEqual(names('rate(m[[[interval]]])'), ['m']);
  const e = extract('vllm:${metric}_total + [[prefix]]_requests + $x');
  assert.deepEqual(e.metrics, []);
  assert.deepEqual(e.dynamic, ['vllm:${metric}_total', '[[prefix]]_requests']);
});

test('extract: __name__ matchers and quoted metric names', () => {
  assert.deepEqual(names('{__name__="DCGM_FI_DEV_GPU_TEMP", gpu="0"}'), ['DCGM_FI_DEV_GPU_TEMP']);
  assert.deepEqual(names('{__name__=~"a_total|b:c"}'), ['a_total', 'b:c']);
  assert.deepEqual(names('{__name__=~"DCGM_.*"}'), [], 'a real regex is not a name');
  assert.deepEqual(names('{__name__!="x"}'), []);
  assert.deepEqual(names('{"otel.metric.name", job="a"}'), ['otel.metric.name']);
  assert.deepEqual(labels('{__name__="x", job="a"}'), ['job'], '__name__ is not reported as a label');
});

test('extract: histogram suffixes stay on the name; absent() and absent_over_time() are marked', () => {
  assert.deepEqual(names('h_bucket + h_sum / h_count'), ['h_bucket', 'h_sum', 'h_count']);
  const e = extract('absent(a) or absent_over_time(b[5m]) or c');
  assert.deepEqual(e.metrics.map(m => [m.name, m.inAbsent]), [['a', true], ['b', true], ['c', false]]);
  assert.equal(extract('sum(absent(a))').metrics[0].inAbsent, true);
});

test('extract: comparisons against number literals, with unit-changing operations marked', () => {
  const c = e => extract(e).comparisons;
  assert.deepEqual(c('avg(r_ratio) by (pod) > 80'), [{ metrics: ['r_ratio'], op: '>', value: 80, scaled: false, summed: false }]);
  assert.deepEqual(c('80 <= r_ratio')[0].value, 80);
  assert.deepEqual(c('r_ratio > bool -2')[0].value, -2);
  assert.deepEqual(c('-2 < r_ratio')[0].value, -2);
  assert.equal(c('r_ratio * 100 > 80')[0].scaled, true);
  assert.equal(c('rate(m[5m]) > 3')[0].scaled, true);
  assert.equal(c('sum(r_ratio) > 3')[0].summed, true);
  assert.equal(c('sum(r_ratio) > 3')[0].scaled, false);
  assert.equal(c('m > $threshold').length, 0, 'a variable is not a literal');
  assert.equal(c('m > n').length, 0);
  assert.equal(c('m > 80 * 2').length, 0, 'a literal with arithmetic after it is not alone');
  assert.equal(c('m - 5 > 3')[0].scaled, true);
  // nested: the inner comparison is on the metric, the outer on count()
  const n = c('count(r_ratio > 0.5) > 3');
  assert.deepEqual(n.map(x => [x.value, x.scaled]), [[0.5, false], [3, true]]);
  assert.deepEqual(c('a > 1 and b < 2').map(x => [x.metrics[0], x.value]), [['a', 1], ['b', 2]]);
  assert.equal(c('m{a!="1"}').length, 0, 'matcher operators are not comparisons');
  assert.equal(c('max_over_time(m_bytes[1h] offset -1d) >= 2048')[0].scaled, false, 'offset -1d is not a subtraction');
});

test('grafanaQuery: label_values, query_result, metrics() and plain PromQL', () => {
  assert.deepEqual(grafanaQuery('label_values(m{a="x,y"}, DCGM_FI_DRIVER_VERSION)'), { expr: 'm{a="x,y"}', label: 'DCGM_FI_DRIVER_VERSION' });
  assert.deepEqual(grafanaQuery('label_values(job)'), { expr: null, label: 'job' });
  assert.deepEqual(grafanaQuery('query_result(topk(5, m))'), { expr: 'topk(5, m)', label: null });
  assert.deepEqual(grafanaQuery('metrics(DCGM_.*)'), { expr: null, label: null });
  assert.deepEqual(grafanaQuery('label_names()'), { expr: null, label: null });
  assert.deepEqual(grafanaQuery('up{job="x"}'), { expr: 'up{job="x"}', label: null });
  assert.deepEqual(grafanaQuery(''), { expr: null, label: null });
});

// ---- YAML -----------------------------------------------------------------------------------------------------------

test('yaml: maps, lists, block and folded scalars, flow, quotes, comments, continuation lines, multiple documents', () => {
  const y = parseYaml(`a: 1
b: "two: 2"   # comment
c: 'it''s'
d: [1, "x", {e: f}]
g: |
  line1
  line2
h: >-
  folded
  text
i:
  - j: k
    l: true
  - plain
  -
    m: null
expr: sum(rate(x[5m]))
  > 0
desc: GPU's memory # not part of it
`);
  assert.deepEqual(y, { a: 1, b: 'two: 2', c: "it's", d: [1, 'x', { e: 'f' }], g: 'line1\nline2\n', h: 'folded text', i: [{ j: 'k', l: true }, 'plain', { m: null }], expr: 'sum(rate(x[5m])) > 0', desc: "GPU's memory" });
  assert.deepEqual(parseYamlDocs('a: 1\n---\n---\nb: 2\n...\n'), [{ a: 1 }, { b: 2 }]);
  assert.equal(parseYaml(''), null);
  assert.equal(parseYaml('just text'), 'just text');
  assert.equal(parseYaml('x: "bad \\. escape"').x, 'bad \\. escape', 'an escape JSON rejects is kept as written');
  assert.equal(parseYaml('x: [unclosed').x, '[unclosed');
  assert.throws(() => parseYaml('a: 1\nnot a pair\n'), /expected "key: value"/);
  assert.throws(() => parseYaml('  a: 1\nb: 2\n'), /unexpected indentation/);
});

// ---- inputs ---------------------------------------------------------------------------------------------------------

test('inputs: Grafana dashboard with rows, collapsed rows, variables and annotations', () => {
  const d = loadQueryFile(fx('dcgm-dashboard.json').text, 'd.json');
  assert.equal(d.type, 'grafana');
  const where = d.queries.map(q => q.where);
  assert.ok(where.includes('panel "PCIe TX" (row "Interconnect")'), 'panels inside a collapsed row');
  assert.ok(where.includes('variable $driver'));
  assert.ok(where.includes('annotation "XID errors"'));
  assert.equal(d.queries.filter(q => q.where === 'variable $instance').length, 1, 'query and definition with the same text count once');
  assert.ok(!where.some(w => w.includes('$interval')), 'interval variables are not queries');
  assert.ok(!where.some(w => w.includes('Notes')), 'text panels have no targets');
});

test('inputs: the Grafana API wrapper and the old rows schema', () => {
  const d = loadQueryFile(fx('legacy-rows-api.json').text, 'l.json');
  assert.equal(d.type, 'grafana');
  assert.deepEqual(d.queries.map(q => q.where), ['panel "PCIe RX" (row "PCIe")', 'panel "Power" (row "PCIe")']);
  const t = loadQueryFile(JSON.stringify({ panels: [{ id: 4, targets: [{ expr: 'm' }, { expr: '' }, null, { datasource: 'x' }] }, null] }), 'x');
  assert.deepEqual(t.queries.map(q => q.where), ['panel id 4']);
});

test('inputs: PrometheusRule objects (multi-document YAML), plain rule files, JSON rules and List objects', () => {
  const crd = loadQueryFile(fx('gpu-alerts.yaml').text, 'a.yaml');
  assert.equal(crd.type, 'prometheusrule');
  assert.deepEqual(crd.records, ['gpu:pcie_tx_bytes:avg']);
  assert.ok(crd.queries.some(q => q.where === 'alert DynamoWorkersBusy (group dynamo.rules)'), 'the second document is read');
  assert.match(crd.queries.find(q => q.where.startsWith('alert GPUMemoryNearlyFull')).expr, /FB_USED_BYTES\n\s+\/ DCGM_FI_DEV_FB_CAPACITY_BYTES > 0.95/);
  const plain = loadQueryFile(fx('serving-rules.yml').text, 's.yml');
  assert.equal(plain.type, 'rules');
  assert.equal(plain.queries.length, 3);
  const json = loadQueryFile(rules('m > 1', { record: 'r:m', expr: 'm' }, { alert: 'NoExpr' }, null), 'r.json');
  assert.deepEqual(json.queries.map(q => q.kind), ['alert', 'record']);
  const list = loadQueryFile(JSON.stringify({ kind: 'List', items: [{ kind: 'PrometheusRule', spec: { groups: [{ rules: [{ alert: 'X', expr: 5 }] }] } }] }), 'l.json');
  assert.deepEqual(list.queries.map(q => [q.where, q.expr]), [['alert X', '5']]);
});

test('inputs: anything else is a usage error', () => {
  assert.throws(() => loadQueryFile('{"apiVersion": "v1", "kind": "ConfigMap"}', 'cm.json'), e => e instanceof UsageError && e.exitCode === 2 && /not a Grafana dashboard or a Prometheus rule file/.test(e.message));
  assert.throws(() => loadQueryFile('a: 1\n  b: [\n', 'bad.yaml'), UsageError);
  assert.throws(() => loadQueryFile('', 'empty.yaml'), UsageError);
  assert.throws(() => loadQueryFile('[1, 2]', 'arr.json'), UsageError);
});

test('scrape: series, # TYPE families with their suffixes, label names', () => {
  const s = parseScrape(`# HELP h_seconds latency
# TYPE h_seconds histogram
# TYPE s summary
s{quantile="0.5"} 1
# TYPE c counter
c_total 3
# TYPE d_total counter
# TYPE g gaugehistogram
# HELP only_help no type line
# EOF
m{a="1",b="x\\"y"} 2
bad line
`, 'x');
  for (const n of ['h_seconds_bucket', 'h_seconds_sum', 'h_seconds_count', 's', 's_sum', 's_count', 'c_total', 'd_total', 'g_bucket', 'g_gcount', 'only_help', 'm']) assert.ok(s.names.has(n), n);
  assert.ok(!s.names.has('h_seconds'), 'a histogram has no series of its own name');
  assert.deepEqual([...s.labels].sort(), ['a', 'b', 'quantile']);
  assert.equal(s.families.get('h_seconds'), 'histogram');
});

test('nearMatch and prefixOf', () => {
  const n = new Set(['foo_total', 'vllm:num_requests_running', 'vllm_x_y', 'DCGM_FI_DEV_XID_ERRORS', 'DCGM_FI_PROF_PCIE_TX_BYTES_PER_SECOND']);
  assert.equal(nearMatch('foo', n), 'foo_total');
  assert.equal(nearMatch('vllm_num_requests_running', n), 'vllm:num_requests_running');
  assert.equal(nearMatch('vllm:x_y', n), 'vllm_x_y');
  assert.equal(nearMatch('DCGM_FI_DEV_XID_ERROR', n), 'DCGM_FI_DEV_XID_ERRORS');
  assert.equal(nearMatch('DCGM_FI_PROF_PCIE_TX_BYTES', n), 'DCGM_FI_PROF_PCIE_TX_BYTES_PER_SECOND', 'the rename map');
  assert.equal(nearMatch('zzz', n), null, 'short names only by the fixed rules');
  assert.equal(nearMatch('completely_different', n), null);
  assert.equal(prefixOf('vllm:num_requests'), 'vllm');
  assert.equal(prefixOf('DCGM_FI_DEV_GPU_TEMP'), 'DCGM');
  assert.equal(prefixOf('up'), 'up');
});

// ---- rules ----------------------------------------------------------------------------------------------------------

const DCGM_NEW = fx('dcgm-exporter-4.10.prom'), DYNAMO = fx('dynamo-frontend.prom');
const OLD_SCRAPE = '# TYPE DCGM_FI_PROF_PCIE_TX_BYTES gauge\nDCGM_FI_PROF_PCIE_TX_BYTES{gpu="0",DCGM_FI_DRIVER_VERSION="550.1"} 1\nDCGM_FI_DEV_GPU_UTIL{gpu="0"} 50\nDCGM_FI_DEV_GPU_UTIL_RATIO{gpu="0"} 0.5\n';

test('renamed: warning without a scrape, error when the scrape has only the new name, info when it still has the old', () => {
  const f = [panel('avg(DCGM_FI_PROF_PCIE_TX_BYTES)')];
  const w = pick(lint(f), 'renamed')[0];
  assert.equal(w.severity, 'warning');
  assert.match(w.message, /goes blank once the exporter is upgraded \(give --scrape/);
  assert.equal(w.source, SOURCES.dcgm410);
  assert.match(w.suggestion, /\(DCGM_FI_PROF_PCIE_TX_BYTES_PER_SECOND or DCGM_FI_PROF_PCIE_TX_BYTES\) covers both/);
  const e = pick(lint(f, [DCGM_NEW]), 'renamed')[0];
  assert.equal(e.severity, 'error');
  assert.match(e.message, /dcgm-exporter-4\.10\.prom\) exports DCGM_FI_PROF_PCIE_TX_BYTES_PER_SECOND and not DCGM_FI_PROF_PCIE_TX_BYTES, so this panel is blank/);
  assert.equal(pick(lint(f, [DCGM_NEW]), 'absent').length, 0, 'the rename explains it; no second finding');
  const i = pick(lint(f, [OLD_SCRAPE]), 'renamed')[0];
  assert.equal(i.severity, 'info');
  // in scope but neither name exported: the rename warning, and the panel is blank today too
  const neither = lint(f, ['DCGM_FI_DEV_GPU_TEMP 1\n']);
  assert.deepEqual(neither.findings.map(x => [x.rule, x.severity]), [['absent', 'error'], ['renamed', 'warning']]);
  assert.match(pick(neither, 'renamed')[0].message, /the scrapes given export neither name/);
});

test('renamed: a replacement that measures something different asks for a rewrite; a histogram family counts as exported', () => {
  const r = lint([rules('rate(dynamo_frontend_event_loop_stall_total[5m]) > 0', 'dynamo_frontend_disconnected_clients > 10')], [DYNAMO]);
  const stall = pick(r, 'renamed', 'dynamo_frontend_event_loop_stall_total')[0];
  assert.equal(stall.severity, 'error', 'the scrape declares the dynamo_frontend_event_loop_delay_seconds histogram');
  assert.match(stall.suggestion, /rewrite the query rather than swap the name: derive stalls from the histogram buckets/);
  assert.match(pick(r, 'renamed', 'dynamo_frontend_disconnected_clients')[0].suggestion, /sum\(dynamo_frontend_model_cancellation_total\) gives the old value/);
  assert.match(pick(r, 'renamed', 'dynamo_frontend_disconnected_clients')[0].message, /this alert can never fire/);
  // every map entry has a source and a known meaning
  for (const x of [...RENAMES, ...LABEL_RENAMES, ...UNIT_CHANGES, ...ADDED]) assert.match(x.source, /^https:\/\//);
  for (const x of RENAMES) assert.ok(x.meaning === 'same' || (x.meaning === 'changed' && x.rewrite), x.from);
  assert.deepEqual(RENAMES.filter(x => x.meaning === 'changed' && !x.from.startsWith('gen_ai')).map(x => x.from), ['dynamo_frontend_disconnected_clients', 'dynamo_frontend_event_loop_stall_total', 'dynamo_tokio_worker_busy_ratio']);
  for (const x of LABEL_RENAMES) assert.ok(x.to || (x.meaning === 'removed' && x.replacedBy.length), x.from);
});

test('renamed: absent() on an old name fires all the time once renamed', () => {
  const r = lint([rules('absent(DCGM_FI_PROF_NVLINK_TX_BYTES)')], [DCGM_NEW]);
  assert.match(pick(r, 'renamed')[0].message, /this absent\(\) alert fires all the time/);
  assert.match(pick(lint([rules('absent(DCGM_FI_PROF_NVLINK_TX_BYTES)')]), 'renamed')[0].message, /fires all the time once the exporter is upgraded/);
});

test('renamed label: in selectors, grouping, label_values() and legends, by scrape evidence', () => {
  const dash = JSON.stringify({ panels: [{ title: 'L', targets: [{ expr: 'DCGM_FI_DEV_GPU_TEMP', legendFormat: '{{ DCGM_FI_DRIVER_VERSION }}' }] }, { title: 'S', targets: [{ expr: 'DCGM_FI_DEV_GPU_TEMP{DCGM_FI_DRIVER_VERSION="550"}' }] }],
    templating: { list: [{ name: 'drv', type: 'query', query: 'label_values(DCGM_FI_DRIVER_VERSION)' }] } });
  const w = pick(lint([dash]), 'renamed', 'DCGM_FI_DRIVER_VERSION');
  assert.deepEqual(w.map(x => [x.where, x.severity]), [['panel "L"', 'warning'], ['panel "S"', 'warning'], ['variable $drv', 'warning']]);
  const e = pick(lint([dash], [DCGM_NEW]), 'renamed', 'DCGM_FI_DRIVER_VERSION');
  assert.ok(e.every(x => x.severity === 'error' && x.metric === null));
  assert.match(e[2].message, /this variable has no values/);
  assert.equal(pick(lint([dash], [OLD_SCRAPE]), 'renamed', 'DCGM_FI_DRIVER_VERSION')[0].severity, 'info');
  assert.match(pick(lint([dash], [DYNAMO]), 'renamed', 'DCGM_FI_DRIVER_VERSION')[0].message, /carry neither label/);
});

// ---- dcgm-exporter's node label (4.6.0-4.8.3, PR #655) ----------------------------------------------------------------

test('Hostname label: dcgm-exporter 4.6.0-4.8.3 renamed it to hostname; error when the scrape has only hostname, info when it still has Hostname', () => {
  const r = LABEL_RENAMES.find(x => x.from === 'Hostname');
  assert.deepEqual([r.to, r.meaning, r.release, r.source], ['hostname', 'same', 'dcgm-exporter 4.6.0-4.8.3', SOURCES.dcgmExporterNotes]);
  assert.match(r.note, /PR #655/);
  assert.equal(r.upgradeWhen, undefined, 'an exporter release: the default wording');
  const dash = JSON.stringify({ panels: [{ title: 'T', targets: [{ expr: 'avg by (Hostname) (DCGM_FI_DEV_GPU_TEMP)', legendFormat: '{{Hostname}}' }] }],
    templating: { list: [{ name: 'node', type: 'query', query: 'label_values(DCGM_FI_DEV_GPU_TEMP, Hostname)' }] } });
  const w = pick(lint([dash]), 'renamed', 'Hostname');
  assert.deepEqual(w.map(x => [x.where, x.severity]), [['panel "T"', 'warning'], ['variable $node', 'warning']]);
  assert.match(w[0].message, /come up empty once the exporter is upgraded/);
  assert.match(w[0].suggestion, /use the label hostname/);
  const e = pick(lint([dash], [DCGM_NEW]), 'renamed', 'Hostname');
  assert.ok(e.length === 2 && e.every(x => x.severity === 'error'));
  assert.match(e[1].message, /carries hostname and not Hostname.*this variable has no values/);
  // a scrape relabelled with Hostname from the node name (this repo's Helm collector) still carries it: info, not error
  const relabelled = 'DCGM_FI_DEV_GPU_TEMP{gpu="0",hostname="gpu-node-1",Hostname="gpu-node-1"} 40\n';
  assert.ok(pick(lint([dash], [relabelled]), 'renamed', 'Hostname').every(x => x.severity === 'info'));
  // the new spelling, and other case variants, are not findings
  assert.equal(pick(lint([panel('avg by (hostname) (DCGM_FI_DEV_GPU_TEMP)')], [DCGM_NEW]), 'renamed').length, 0);
  assert.equal(pick(lint([panel('avg by (HOSTNAME) (DCGM_FI_DEV_GPU_TEMP)')]), 'renamed').length, 0);
});

// ---- Kubernetes attributes (OpenTelemetry semantic conventions v1.46.0) ------------------------------------------------

const K8S_OLD = '# TYPE k8s_pod_volume_available gauge\nk8s_pod_volume_available{k8s_pod_name="vllm-0",k8s_volume_name="model-cache",k8s_volume_type="persistentVolumeClaim"} 1e11\n'
  + '# TYPE k8s_hpa_desired_pods gauge\nk8s_hpa_desired_pods{k8s_hpa_name="vllm",k8s_hpa_scaletargetref_kind="Deployment",k8s_hpa_scaletargetref_name="vllm",k8s_hpa_scaletargetref_api_version="apps/v1"} 4\n';
const K8S_NEW = K8S_OLD.replace(/k8s_volume_/g, 'k8s_pod_volume_').replace(/k8s_hpa_scaletargetref_/g, 'k8s_hpa_scale_target_ref_');

test('k8s semconv v1.46.0: the map holds the five renamed attributes as Prometheus labels, each with its source and wording', () => {
  const k = LABEL_RENAMES.filter(x => x.release === 'OpenTelemetry semantic conventions v1.46.0');
  assert.deepEqual(k.map(x => [x.from, x.to]), [
    ['k8s_volume_name', 'k8s_pod_volume_name'], ['k8s_volume_type', 'k8s_pod_volume_type'],
    ['k8s_hpa_scaletargetref_kind', 'k8s_hpa_scale_target_ref_kind'], ['k8s_hpa_scaletargetref_name', 'k8s_hpa_scale_target_ref_name'],
    ['k8s_hpa_scaletargetref_api_version', 'k8s_hpa_scale_target_ref_api_version']]);
  for (const x of k) {
    assert.equal(x.meaning, 'same');
    assert.equal(x.source, SOURCES.semconv146);
    assert.match(x.note, /deprecated, not removed/);
    assert.match(x.upgradeWhen, /semantic conventions v1\.46\.0/);
  }
  assert.match(k[0].note, /PR #4156/);
  assert.match(k[1].note, /local member of k8s\.pod\.volume\.type/);
  assert.match(k[2].note, /PR #1755/);
});

test('k8s semconv v1.46.0: model-volume and autoscaler panels, by scrape evidence, worded for an emitter not an exporter', () => {
  const f = [JSON.stringify({ panels: [
    { title: 'Model cache free', targets: [{ expr: 'min by (k8s_volume_name) (k8s_pod_volume_available{k8s_volume_type="persistentVolumeClaim"})' }] },
    { title: 'Engine replicas', targets: [{ expr: 'k8s_hpa_desired_pods{k8s_hpa_scaletargetref_kind="Deployment"}', legendFormat: '{{k8s_hpa_scaletargetref_name}}' }] }] })];
  const w = lint(f);
  assert.deepEqual(pick(w, 'renamed').map(x => [x.where, x.label, x.severity]), [
    ['panel "Model cache free"', 'k8s_volume_name', 'warning'], ['panel "Model cache free"', 'k8s_volume_type', 'warning'],
    ['panel "Engine replicas"', 'k8s_hpa_scaletargetref_kind', 'warning'], ['panel "Engine replicas"', 'k8s_hpa_scaletargetref_name', 'warning']]);
  assert.match(pick(w, 'renamed', 'k8s_volume_name')[0].message, /come up empty once the instrumentation or Collector moves to semantic conventions v1\.46\.0/);
  assert.doesNotMatch(pick(w, 'renamed', 'k8s_volume_name')[0].message, /exporter is upgraded/);
  assert.match(pick(w, 'renamed', 'k8s_hpa_scaletargetref_name')[0].suggestion, /use the label k8s_hpa_scale_target_ref_name/);
  // a scrape on the new names: blank today, error
  assert.ok(pick(lint(f, [K8S_NEW]), 'renamed').every(x => x.severity === 'error'));
  // a scrape still on the old names: info, with the emitter wording
  const i = pick(lint(f, [K8S_OLD]), 'renamed');
  assert.ok(i.length === 4 && i.every(x => x.severity === 'info'));
  assert.match(i[0].message, /migrate before the instrumentation or Collector moves/);
  // an emitter in transition carrying both: info (not blank yet)
  assert.ok(pick(lint(f, [K8S_OLD + K8S_NEW.replace(/vllm-0/, 'vllm-1').replace(/k8s_hpa_name="vllm"/, 'k8s_hpa_name="vllm2"')]), 'renamed').every(x => x.severity === 'info'));
  // the new names, and unrelated k8s labels, are not findings
  assert.equal(pick(lint([panel('k8s_pod_volume_available{k8s_pod_volume_name="model-cache", k8s_pod_name="vllm-0"}')], [K8S_NEW]), 'renamed').length, 0);
  // alert rules and by()/on() groupings are read the same way
  const r = lint([rules('k8s_pod_volume_available / on (k8s_pod_name, k8s_volume_name) k8s_pod_volume_capacity < 0.1')], [K8S_NEW]);
  assert.deepEqual(pick(r, 'renamed').map(x => [x.label, x.severity]), [['k8s_volume_name', 'error']]);
});

// ---- OpenTelemetry GenAI usage metrics (semantic-conventions-genai v0.1.0, PR #374) ----------------------------------

const GENAI_OLD = fx('genai-old-emitter.prom'), GENAI_NEW = fx('genai-new-emitter.prom');
const IN = 'gen_ai_client_inference_usage_input_tokens_total', OUT = 'gen_ai_client_inference_usage_output_tokens_total';

test('genai: the map holds the three old series, their dotted spellings and the removed label, each with its source', () => {
  const g = RENAMES.filter(x => x.from.startsWith('gen_ai'));
  assert.deepEqual(g.map(x => x.from), ['gen_ai_client_token_usage_sum', 'gen_ai_client_token_usage_count', 'gen_ai_client_token_usage_bucket',
    'gen_ai.client.token.usage_sum', 'gen_ai.client.token.usage_count', 'gen_ai.client.token.usage_bucket']);
  for (const x of g) {
    assert.equal(x.meaning, 'changed');
    assert.equal(x.source, SOURCES.genai);
    assert.deepEqual(Object.keys(x.variants), ['input', 'output']);
  }
  assert.equal(g[3].to, 'gen_ai.client.inference.usage.input_tokens_total');
  assert.match(g[3].rewrite, /\{"gen_ai\.client\.inference\.usage\.output_tokens_total"\}/, 'dotted names are quoted in the rewrite');
  assert.equal(g[5].variants.output.to, 'gen_ai.client.inference.operation.output_tokens_bucket');
  const label = LABEL_RENAMES.find(x => x.from === 'gen_ai_token_type');
  assert.equal(label.to, null);
  assert.ok(label.replacedBy.includes(IN) && label.replacedBy.includes(OUT));
  assert.match(SOURCES.genaiPython, /opentelemetry-python-genai\/issues\/1176$/);
});

test('genai: variantOf reads only an exact matcher on the label', () => {
  assert.equal(variantOf('x{gen_ai_token_type="output"}', 'gen_ai_token_type'), 'output');
  assert.equal(variantOf("x{a='b', gen_ai_token_type = 'input'}", 'gen_ai_token_type'), 'input');
  assert.equal(variantOf('x{gen_ai_token_type=~"in.*"}', 'gen_ai_token_type'), null, 'a regex picks nothing');
  assert.equal(variantOf('x{gen_ai_token_type!="input"}', 'gen_ai_token_type'), null);
  assert.equal(variantOf('x{my_gen_ai_token_type="input"}', 'gen_ai_token_type'), null, 'another label that ends the same');
  assert.equal(variantOf('x', 'gen_ai_token_type'), null);
  assert.equal(variantOf('x{a="b"}', null), null);
});

test('genai: the token-type matcher picks the replacement and the rewrite', () => {
  const r = lint([panel('sum(rate(gen_ai_client_token_usage_sum{gen_ai_token_type="input"}[5m]))', 'sum(rate(gen_ai_client_token_usage_sum{gen_ai_token_type="output"}[5m]))',
    'sum by (gen_ai_token_type) (rate(gen_ai_client_token_usage_sum[5m]))', 'histogram_quantile(0.99, sum by (le) (rate(gen_ai_client_token_usage_bucket{gen_ai_token_type="output"}[5m])))',
    'sum(rate(gen_ai_client_token_usage_count{gen_ai_token_type="input"}[5m]))', 'sum(rate(gen_ai_client_token_usage_sum{gen_ai_token_type="reasoning"}[5m]))')]);
  const m = pick(r, 'renamed').filter(x => x.metric);
  assert.ok(m.every(x => x.severity === 'warning'), 'no scrape: it breaks on upgrade');
  assert.match(m[0].suggestion, new RegExp(`input-token counter and drop the gen_ai_token_type matcher: ${IN}`));
  assert.match(m[0].message, new RegExp(`replaces gen_ai_client_token_usage_sum with ${IN};`));
  assert.match(m[1].suggestion, new RegExp(`output-token counter .*: ${OUT}`));
  assert.match(m[2].message, new RegExp(`with ${IN} and ${OUT};`), 'over both types: both counters');
  assert.match(m[2].suggestion, /one query per counter, or their sum/);
  assert.match(m[3].suggestion, /use gen_ai_client_inference_operation_output_tokens_bucket and drop/);
  assert.match(m[4].suggestion, /count operations with gen_ai_client_inference_operation_input_tokens_count/);
  assert.match(m[5].suggestion, /one query per counter/, 'a value with no variant falls back to the general rewrite');
  for (const x of m) assert.match(x.message, /embeddings get gen_ai\.client\.embeddings\.operation\.input_tokens/);
});

test('genai: severities by scrape; both conventions at once is info and says a single name undercounts', () => {
  const dash = fx('genai-dashboard.json'), rulesFile = fx('genai-rules.yaml');
  const n = lint([dash, rulesFile], [GENAI_NEW]);
  assert.equal(n.summary.warnings + n.summary.infos, 0);
  assert.equal(n.summary.errors, 16, 'six panels/variable and three rules on the old names, each with the label');
  assert.equal(pick(n, 'absent').length, 0, 'the renames explain the missing series; the duration histogram is still exported');
  const absentAlert = n.findings.find(x => x.where.startsWith('alert GenAIUsageMissing'));
  assert.match(absentAlert.message, /this absent\(\) alert fires all the time/);
  const old = lint([dash], [GENAI_OLD]);
  assert.ok(old.findings.every(x => x.severity === 'info'), 'the old emitter still exports everything');
  const mixed = lint([dash], [GENAI_OLD, GENAI_NEW]);
  const sum = mixed.findings.find(x => x.metric === 'gen_ai_client_token_usage_sum');
  assert.equal(sum.severity, 'info');
  assert.match(sum.message, /opentelemetry-python-genai does not emit the new metrics yet, issue #1176.*undercounts the fleet: add the two/);
  assert.ok(mixed.findings.filter(x => x.label === 'gen_ai_token_type').every(x => x.severity === 'info'), 'the old scrape still carries the label');
  // a scrape of another exporter carries neither: the rename warns, nothing is absent (no gen_ai coverage)
  const other = lint([dash], [DCGM_NEW]);
  assert.ok(other.findings.every(x => x.severity === 'warning' && x.rule === 'renamed'));
  assert.match(other.findings.find(x => x.label).message, /carry neither it nor the replacement metrics/);
  assert.ok(other.unchecked.includes('gen_ai_client_operation_duration_bucket'));
});

test('genai: coverage by the gen prefix; a gen_ai scrape does not mark other exporters absent', () => {
  const r = lint([panel('rate(gen_ai_client_operation_durationn_bucket[5m])', 'DCGM_FI_DEV_GPU_TEMP', 'vllm:num_requests_running')], [GENAI_NEW]);
  const a = pick(r, 'absent');
  assert.deepEqual(a.map(x => x.metric), ['gen_ai_client_operation_durationn_bucket']);
  assert.match(a[0].suggestion, /did you mean gen_ai_client_operation_duration_bucket\?/);
  assert.deepEqual(r.unchecked, ['DCGM_FI_DEV_GPU_TEMP', 'vllm:num_requests_running']);
  assert.equal(prefixOf('gen_ai.client.token.usage_sum'), 'gen');
});

test('genai: dotted names (Prometheus 3 UTF-8) and the label removal in groupings, legends and label_values()', () => {
  const d = lint([panel('sum(rate({"gen_ai.client.token.usage_sum", gen_ai_token_type="output"}[5m]))')]);
  const x = d.findings.find(f => f.metric);
  assert.equal(x.metric, 'gen_ai.client.token.usage_sum');
  assert.match(x.suggestion, /\{"gen_ai\.client\.inference\.usage\.output_tokens_total"\}/);
  const dash = JSON.stringify({ panels: [{ title: 'L', targets: [{ expr: 'sum by (gen_ai_request_model) (rate(gen_ai_client_inference_usage_input_tokens_total[5m]))', legendFormat: '{{gen_ai_token_type}}' }] }],
    templating: { list: [{ name: 't', type: 'query', query: 'label_values(gen_ai_token_type)' }] } });
  const w = pick(lint([dash]), 'renamed', 'gen_ai_token_type');
  assert.deepEqual(w.map(f => [f.where, f.severity]), [['panel "L"', 'warning'], ['variable $t', 'warning']]);
  const e = pick(lint([dash], [GENAI_NEW]), 'renamed', 'gen_ai_token_type');
  assert.ok(e.every(f => f.severity === 'error'));
  assert.match(e[1].message, /this variable has no values/);
  assert.match(e[0].suggestion, /^split by metric name instead of by gen_ai_token_type:/);
});

test('genai: CLI --json and --fail on the fixtures', () => {
  const j = run('metrics-lint', path.join(FX, 'genai-dashboard.json'), path.join(FX, 'genai-rules.yaml'), '--scrape', path.join(FX, 'genai-new-emitter.prom'), '--json', '--fail');
  assert.equal(j.status, 3);
  const out = JSON.parse(j.stdout);
  assert.equal(out.summary.errors, 16);
  assert.deepEqual(out.scrapes[0].prefixes, ['gen']);
  assert.equal(run('metrics-lint', path.join(FX, 'genai-dashboard.json'), '--scrape', path.join(FX, 'genai-old-emitter.prom'), '--fail').status, 0, 'info only');
});

test('unit-change: only with a scrape that has the new field and not the old; the threshold is converted', () => {
  const f = [rules('DCGM_FI_DEV_GPU_UTIL > 90', 'DCGM_FI_DEV_FB_USED > 40960')];
  assert.equal(pick(lint(f), 'unit-change').length, 0, 'no scrape: we cannot know which field the exporter has');
  const r = lint(f, [DCGM_NEW]);
  const [util, fb] = pick(r, 'unit-change');
  assert.equal(util.severity, 'error');
  assert.match(util.suggestion, /DCGM_FI_DEV_GPU_UTIL_RATIO > 0\.9$/);
  assert.match(fb.suggestion, /DCGM_FI_DEV_FB_USED_BYTES > 42949672960$/);
  assert.equal(pick(r, 'absent').length, 0);
  assert.equal(pick(lint(f, [OLD_SCRAPE]), 'unit-change').length, 0, 'the old field is still exported');
  assert.match(pick(lint([panel('DCGM_FI_DEV_GPU_UTIL')], [DCGM_NEW]), 'unit-change')[0].suggestion, /divide percent thresholds by 100 \(80 → 0\.8\)$/);
});

test('ratio-threshold: a percent threshold on a 0–1 ratio, a MiB-looking threshold on bytes', () => {
  const r = lint([rules('avg(DCGM_FI_DEV_GPU_UTIL_RATIO) > 90', 'DCGM_FI_DEV_GPU_UTIL_RATIO < 50', 'DCGM_FI_DEV_GPU_UTIL_RATIO > 0.9', 'DCGM_FI_DEV_GPU_UTIL_RATIO * 100 > 90',
    'sum by (pod) (DCGM_FI_DEV_GPU_UTIL_RATIO) > 2', 'DCGM_FI_DEV_FB_USED_BYTES > 70000', 'sum(DCGM_FI_DEV_FB_USED_BYTES) > 1000', 'DCGM_FI_DEV_FB_USED_BYTES > 0', 'max(dynamo_tokio_worker_busy_ratio) > 800',
    'my_cache_ratio >= 250')]);
  const got = pick(r, 'ratio-threshold').map(x => [x.where, x.severity, x.suggestion]);
  assert.deepEqual(got, [
    ['alert A0 (group g)', 'error', 'compare with 0.9 (90%)'],
    ['alert A1 (group g)', 'error', 'compare with 0.5 (50%)'],
    ['alert A9 (group g)', 'error', 'use a threshold between 0 and 1'],
    ['alert A5 (group g)', 'warning', 'if 70000 is MiB, compare with 73400320000'],
    ['alert A6 (group g)', 'warning', 'if 1000 is MiB, compare with 1048576000'],
  ]);
  assert.match(pick(r, 'ratio-threshold')[0].message, /never holds, so this never fires/);
  assert.match(pick(r, 'ratio-threshold')[1].message, /always holds, so this always fires/);
  assert.equal(pick(r, 'ratio-threshold')[2].source, null, 'not a DCGM field');
});

test('absent: only with a scrape and only for exporters it covers; absent() and recording rules are exempt', () => {
  const f = [rules('DCGM_FI_DEV_XID_ERROR > 0', 'absent(DCGM_FI_DEV_MISSING)', 'kube_pod_info > 0', { record: 'job:gpu_temp:avg', expr: 'avg(DCGM_FI_DEV_GPU_TEMP)' }, 'job:gpu_temp:avg > 80',
    'dynamo_frontend_time_to_first_token_seconds_bucket > 0', 'go_goroutines > 1000', 'DCGM_FI_DEV_SM_CLOCK > 0')];
  assert.equal(pick(lint(f), 'absent').length, 0, 'no scrape, no absent findings');
  const r = lint(f, [DCGM_NEW, DYNAMO]);
  assert.deepEqual(pick(r, 'absent').map(x => [x.metric, x.suggestion]), [['DCGM_FI_DEV_XID_ERROR', 'did you mean DCGM_FI_DEV_XID_ERRORS?'],
    ['DCGM_FI_DEV_SM_CLOCK', 'check the exporter\'s version and its collector list (a field that isn\'t collected isn\'t exported)']]);
  assert.match(pick(r, 'absent')[0].message, /this alert can never fire/);
  assert.deepEqual(r.unchecked, ['go_goroutines', 'kube_pod_info']);
  assert.equal(r.summary.unchecked, 2);
  assert.match(pick(lint([panel('DCGM_FI_DEV_SM_CLOCK')], [DCGM_NEW]), 'absent')[0].message, /this panel is blank/);
  // a metric used both inside and outside absent() is checked
  assert.equal(pick(lint([rules('absent(DCGM_FI_X_Y) or DCGM_FI_X_Y > 1')], [DCGM_NEW]), 'absent').length, 1);
});

test('fixtures end to end: dashboard and rules against dcgm-exporter 4.10 and Dynamo scrapes', () => {
  const r = metricsLint({ files: ['dcgm-dashboard.json', 'legacy-rows-api.json', 'gpu-alerts.yaml', 'serving-rules.yml'].map(fx), scrapes: [DCGM_NEW, DYNAMO] });
  assert.deepEqual({ errors: r.summary.errors, warnings: r.summary.warnings, infos: r.summary.infos }, { errors: 32, warnings: 1, infos: 0 });
  assert.equal(r.summary.files, 4);
  assert.equal(r.summary.scrapes, 2);
  const by = r.findings.reduce((m, f) => ((m[f.rule] = (m[f.rule] || 0) + 1), m), {});
  assert.deepEqual(by, { 'unit-change': 3, renamed: 27, 'ratio-threshold': 2, absent: 1 });
  for (const f of r.findings) for (const k of ['file', 'where', 'kind', 'expr', 'rule', 'severity', 'message', 'suggestion', 'source']) assert.ok(k in f, k);
  assert.deepEqual(r.scrapes.map(s => s.prefixes), [['DCGM'], ['dynamo', 'trtllm']]);
  // errors before warnings within a file
  const alerts = r.findings.filter(x => x.file.endsWith('gpu-alerts.yaml')).map(x => x.severity);
  assert.deepEqual(alerts, [...alerts].sort((a, b) => ['error', 'warning', 'info'].indexOf(a) - ['error', 'warning', 'info'].indexOf(b)));
  const text = metricsLintText(r);
  assert.match(text, /checked against 2 scrapes/);
  assert.match(text, /dcgm-dashboard\.json \(Grafana dashboard, 12 queries\): 18 findings/);
  assert.match(text, /gpu-alerts\.yaml \(PrometheusRule, 12 queries\)/);
  assert.match(text, /not checked against a scrape \(no scrape from their exporter\): kube_pod_info/);
  assert.match(text, /32 errors, 1 warning, 0 info\n$/);
  const clean = metricsLintText(lint([panel('m')]));
  assert.match(clean, /no --scrape given/);
  assert.match(clean, /f0\.json \(Grafana dashboard, 1 queries\): no findings/);
  const many = lint([panel(...Array.from({ length: 14 }, (_, i) => `other_metric_${i}`))], ['DCGM_FI_DEV_GPU_TEMP 1\n']);
  assert.match(metricsLintText(many), /… \(14\)/);
});

// ---- CLI ------------------------------------------------------------------------------------------------------------

test('CLI: text, --json, --fail exit codes, repeated --scrape, usage errors', () => {
  const d = path.join(FX, 'dcgm-dashboard.json'), a = path.join(FX, 'gpu-alerts.yaml');
  const t = run('metrics-lint', d, '--scrape', path.join(FX, 'dcgm-exporter-4.10.prom'));
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /ERROR {3}renamed {9}panel "PCIe TX"/);
  const j = run('metrics-lint', d, a, '--scrape', path.join(FX, 'dcgm-exporter-4.10.prom'), '--scrape', path.join(FX, 'dynamo-frontend.prom'), '--json');
  const out = JSON.parse(j.stdout);
  assert.equal(out.summary.scrapes, 2, 'both --scrape flags are read');
  assert.ok(out.findings.length > 5);
  const comma = JSON.parse(run('metrics-lint', d, '--json', '--scrape', `${path.join(FX, 'dcgm-exporter-4.10.prom')},${path.join(FX, 'dynamo-frontend.prom')}`).stdout);
  assert.equal(comma.summary.scrapes, 2);
  const f = run('metrics-lint', '--fail', d, '--scrape', path.join(FX, 'dcgm-exporter-4.10.prom'));
  assert.equal(f.status, 3, 'errors with --fail');
  assert.match(f.stdout, /dcgm-dashboard\.json/, 'a FILE right after --fail is still a FILE');
  assert.equal(run('metrics-lint', path.join(FX, 'serving-rules.yml'), '--fail').status, 0, 'warnings only');
  const u = run('metrics-lint');
  assert.equal(u.status, 2);
  assert.match(u.stderr, /give one or more Grafana dashboard JSON or Prometheus rule files/);
  assert.equal(run('metrics-lint', path.join(FX, 'nope.json')).status, 2);
  assert.equal(run('metrics-lint', d, '--scrape').status, 2);
  const nj = run('metrics-lint', path.join(FX, 'dynamo-frontend.prom'), '--json');
  assert.equal(nj.status, 2, 'a scrape given as FILE');
  assert.match(JSON.parse(nj.stdout).error, /looks like Prometheus \/metrics text; give it with --scrape/);
  assert.match(run('--help').stdout, /gpu-health metrics-lint FILE\.\.\. \[--scrape F\[,F\]\] \[--fail\]/);
});

// ---- AMD device-metrics-exporter ------------------------------------------------------------------------------------

test('AMD v1.4.0 renames: exactly the 17 pairs of the release notes table, each with its source', () => {
  const amd = RENAMES.filter(x => x.release === 'AMD device-metrics-exporter v1.4.0');
  assert.equal(amd.length, 17);
  for (const x of amd) { assert.equal(x.meaning, 'same'); assert.equal(x.source, SOURCES.amdExporter); assert.match(x.note, /do not say whether the old name/); }
  const map = Object.fromEntries(amd.map(x => [x.from, x.to]));
  assert.equal(map.xgmi_neighbor_0_request_tx, 'gpu_xgmi_nbr_0_req_tx');
  assert.equal(map.xgmi_neighbor_5_tx_throughput, 'gpu_xgmi_nbr_5_tx_thrput');
  assert.equal(map.pcie_nac_received_count, 'pcie_nack_received_count');
  assert.equal(map.gpu_violation_soc_thermal_residency_accumulated, 'gpu_violation_socket_thermal_residency_accumulated');
  // the table has no neighbor 1 request row and no neighbor 2-5 NOP rows: nothing is inferred from the pattern
  assert.equal(map.xgmi_neighbor_1_request_tx, undefined);
  assert.equal(map.xgmi_neighbor_2_nop_tx, undefined);
  assert.match(amd.find(x => x.from === 'pcie_nac_received_count').note, /config\.json/);
  // every rename target is a name gpu-health's AMD profile or AMD's notes use: lower case, gpu_ or pcie_
  for (const x of amd) assert.match(x.to, /^(gpu|pcie)_[a-z0-9_]+$/);
});

test('AMD dashboard and alerts against an exporter on the new names (high-resolution mode on)', () => {
  const r = lint([fx('amd-dashboard.json'), fx('amd-alerts.yaml')], [fx('amd-exporter-1.5.prom')]);
  const renamed = pick(r, 'renamed').map(f => [f.metric, f.severity]);
  assert.deepEqual(renamed.sort(), [
    ['gpu_violation_proc_hot_residency_accumulated', 'error'], ['gpu_violation_soc_thermal_residency_accumulated', 'error'],
    ['gpu_violation_vr_thermal_tracking_accumulated', 'error'], ['pcie_nac_received_count', 'error'],
    ['xgmi_neighbor_0_tx_throughput', 'error'], ['xgmi_neighbor_1_nop_tx', 'error']]);
  const x = pick(r, 'renamed', 'xgmi_neighbor_0_tx_throughput')[0];
  assert.match(x.message, /this panel is blank/);
  assert.match(x.suggestion, /replace xgmi_neighbor_0_tx_throughput with gpu_xgmi_nbr_0_tx_thrput/);
  // AFID errors: not exported in high-resolution mode, so blank, and the conditional finding replaces `absent`
  const afid = pick(r, 'conditional', 'gpu_afid_errors');
  assert.deepEqual(afid.map(f => [f.kind, f.severity]), [['panel', 'error'], ['alert', 'error']]);
  assert.match(afid[1].message, /alert can never fire.*high-resolution mode \(CommonConfig\.HighResolution\).*likely reason/);
  assert.equal(pick(r, 'absent', 'gpu_afid_errors').length, 0);
  // a field a newer driver deprecates, missing from the scrape
  const vcn = pick(r, 'conditional', 'gpu_vcn_activity')[0];
  assert.equal(vcn.severity, 'error');
  assert.match(vcn.message, /is deprecated when the GPU driver is 6\.14\.14 or later/);
  assert.match(vcn.suggestion, /gpu_vcn_busy_instantaneous or gpu_jpeg_busy_instantaneous.*don't pair them/);
  // ECC totals: a known issue, never more than info, even with a scrape that exports them
  assert.deepEqual(pick(r, 'conditional', 'gpu_ecc_uncorrect_total').map(f => f.severity), ['info']);
  // the process label: info, the scrape can't tell
  assert.deepEqual(pick(r, 'conditional', 'kfd_process_id').map(f => f.severity), ['info']);
  // queries on names that are already right are not flagged by anything
  for (const m of ['gpu_gfx_activity', 'gpu_xgmi_nbr_2_tx_thrput', 'gpu_junction_temperature', 'gpu_used_vram']) assert.equal(r.findings.filter(f => f.metric === m).length, 0, m);
  assert.equal(r.summary.errors, 9);
});

test('AMD: an exporter still on the old names makes the renames info, and the conditional series info', () => {
  const r = lint([fx('amd-dashboard.json'), fx('amd-alerts.yaml')], [fx('amd-exporter-1.3.prom')]);
  for (const m of ['xgmi_neighbor_0_tx_throughput', 'xgmi_neighbor_1_nop_tx', 'gpu_violation_vr_thermal_tracking_accumulated', 'pcie_nac_received_count'])
    assert.deepEqual(pick(r, 'renamed', m).map(f => f.severity), ['info'], m);
  const afid = pick(r, 'conditional', 'gpu_afid_errors');
  assert.ok(afid.length && afid.every(f => f.severity === 'info'));
  assert.match(afid[0].message, /exports it, so this works today/);
  assert.deepEqual(pick(r, 'conditional', 'gpu_vcn_activity').map(f => f.severity), ['info']);
  assert.match(pick(r, 'conditional', 'kfd_process_id')[0].message, /carries it today/);
  // the new-name panel is blank against an old exporter: `absent`, with the rename as the hint
  const n = pick(r, 'absent', 'gpu_xgmi_nbr_2_tx_thrput');
  assert.equal(n.length, 1);
});

test('AMD without a scrape: renames warn, high-resolution mode is info, a driver deprecation warns', () => {
  const r = lint([fx('amd-dashboard.json'), fx('amd-alerts.yaml')]);
  assert.ok(pick(r, 'renamed').every(f => f.severity === 'warning'));
  assert.ok(pick(r, 'conditional', 'gpu_afid_errors').every(f => f.severity === 'info'));
  assert.deepEqual(pick(r, 'conditional', 'gpu_vcn_activity').map(f => f.severity), ['warning']);
  assert.match(pick(r, 'conditional', 'gpu_vcn_activity')[0].message, /give --scrape/);
  assert.equal(r.summary.errors, 0);
  // the label in either spelling, in a matcher, a grouping or a legend
  const q = lint([panel('sum by (KFD_PROCESS_ID) (gpu_used_vram)'), JSON.stringify({ panels: [{ title: 'p', targets: [{ expr: 'gpu_used_vram', legendFormat: '{{kfd_process_id}}' }] }] })]);
  assert.deepEqual(pick(q, 'conditional').map(f => f.label).sort(), ['KFD_PROCESS_ID', 'kfd_process_id']);
});

test('AMD conditional edge cases: absent() alerts, recording rules, a scrape from another exporter, MMA has no replacement', () => {
  const s = fx('amd-exporter-1.5.prom');
  // an absent() alert on a series high-resolution mode drops fires all the time
  const a = lint([rules('absent(gpu_afid_errors)')], [s]);
  assert.match(pick(a, 'conditional', 'gpu_afid_errors')[0].message, /absent\(\) alert fires all the time/);
  // a recording rule that produces the name means it is not missing
  const rec = lint([rules({ record: 'gpu_afid_errors', expr: 'vector(0)' }, 'gpu_afid_errors > 0')], [s]);
  assert.ok(pick(rec, 'conditional', 'gpu_afid_errors').every(f => f.severity !== 'error'));
  // a scrape of dcgm-exporter says nothing about AMD series: severity as without a scrape
  const nv = lint([rules('gpu_afid_errors > 0')], [fx('dcgm-exporter-4.10.prom')]);
  assert.deepEqual(pick(nv, 'conditional', 'gpu_afid_errors').map(f => f.severity), ['info']);
  assert.equal(pick(nv, 'absent', 'gpu_afid_errors').length, 0);
  // MMA activity: deprecated with nothing named to replace it
  const mma = lint([panel('avg(gpu_mma_activity)')]);
  assert.match(pick(mma, 'conditional', 'gpu_mma_activity')[0].suggestion, /no replacement is named/);
  // the text output names the rule and the source
  const t = metricsLintText(lint([fx('amd-alerts.yaml')], [s]));
  assert.match(t, /ERROR {3}conditional {5}alert AMDAfidErrors/);
  assert.match(t, /source: https:\/\/instinct\.docs\.amd\.com\//);
});

test('AMD CLI: --fail exits 3 on the AMD fixtures against the new exporter, --json carries the conditional rule', () => {
  const p = run('metrics-lint', path.join(FX, 'amd-alerts.yaml'), '--scrape', path.join(FX, 'amd-exporter-1.5.prom'), '--json', '--fail');
  assert.equal(p.status, 3, p.stderr);
  const j = JSON.parse(p.stdout);
  assert.ok(j.findings.some(f => f.rule === 'conditional' && f.metric === 'gpu_afid_errors' && f.severity === 'error'));
  const ok = run('metrics-lint', path.join(FX, 'amd-alerts.yaml'), '--scrape', path.join(FX, 'amd-exporter-1.3.prom'), '--fail');
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
});
