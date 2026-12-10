// gpu-health collectors: dcgm-exporter collector lists against gpu-health's checks and the exporter's own rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { collectors, collectorsText, parseCollectorCsv, requirements, exporterVersion, parseVersion, loadFile, RETIRED, UsageError } from '../src/collectors.mjs';
import { VENDORS, CHECKS } from '../src/vendors.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EX = f => path.join(ROOT, 'examples', 'collectors', f);
const ex = f => ({ file: EX(f), text: fs.readFileSync(EX(f), 'utf8') });
// the CLI runs in a child process: its coverage goes to a scratch directory, not into this package's floor
const ENV = Object.assign({}, process.env, { NODE_V8_COVERAGE: fs.mkdtempSync(path.join(os.tmpdir(), 'gh-col-cov-')) });
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'gpu-health.mjs'), 'collectors', ...args], { encoding: 'utf8', env: ENV });
const csv = (...lines) => lines.join('\n') + '\n';
const run = (files, o = {}) => collectors({ files: files.map(([file, text]) => ({ file, text })), ...o });
const rules = r => r.findings.map(f => `${f.severity}:${f.rule}`);
const check = (r, name, source) => r.checks.find(c => c.check === name && (!source || c.source === source));

// every field gpu-health reads, so a list can be built that covers all checks
const ALL = requirements().flatMap(q => q.fields);
const FULL = csv('# everything gpu-health reads', ...[...new Set(ALL)].map(f => `${f}, ${/TOTAL|REMAPPED_ROWS/.test(f) ? 'counter' : 'gauge'}, help`));

test('collector CSV: three columns, comments, help with commas, types and names', () => {
  const r = parseCollectorCsv(csv(
    '# comment', '', '  # indented comment',
    'DCGM_FI_DEV_SM_CLOCK, gauge, SM clock frequency (in MHz).',
    'DCGM_FI_PROF_PCIE_TX_BYTES, gauge, The rate of data transmitted over the PCIe bus - including both protocol headers and data payloads - in bytes, per second.',
    'DCGM_FI_DRIVER_VERSION, label, Driver version.',
    'DCGM_FI_DEV_GPU_TEMP, Gauge, mixed case type',
    'DCGM_FI_DEV_POWER_USAGE, histogram, not a type the exporter takes',
    'DCGM_FI_DEV_FB_USED gauge help without commas',
    'nvidia_gpu_temp, gauge, not a DCGM field'));
  assert.deepEqual(r.fields.map(f => [f.name, f.type, f.line]), [
    ['DCGM_FI_DEV_SM_CLOCK', 'gauge', 4], ['DCGM_FI_PROF_PCIE_TX_BYTES', 'gauge', 5], ['DCGM_FI_DRIVER_VERSION', 'label', 6],
    ['DCGM_FI_DEV_GPU_TEMP', 'gauge', 7], ['DCGM_FI_DEV_POWER_USAGE', 'histogram', 8], ['nvidia_gpu_temp', 'gauge', 10]]);
  assert.match(r.fields[1].help, /in bytes, per second\.$/);
  assert.deepEqual(r.issues.map(i => [i.rule, i.severity, i.line]), [['bad-type', 'error', 8], ['malformed', 'error', 9], ['unknown-field', 'warning', 10]]);
});

test('requirements follow the code: every check, the throttle bitmask, XID, and config mappings', () => {
  const reqs = requirements();
  const by = Object.fromEntries(reqs.map(q => [q.check, q.fields]));
  for (const c of Object.keys(CHECKS)) assert.ok(by[c] && by[c].length, `check ${c} has DCGM fields`);
  assert.deepEqual(by.faults, ['DCGM_FI_DEV_XID_ERRORS']);
  assert.deepEqual(by.throttle.sort(), ['DCGM_FI_DEV_CLOCKS_EVENT_REASONS', 'DCGM_FI_DEV_CLOCK_THROTTLE_REASONS']);
  assert.ok(by.ecc.includes('DCGM_FI_DEV_ECC_DBE_AGG_TOTAL'));
  // a field mapped in the config counts: a list with only FB_USED_BYTES covers memory once it is mapped
  const mapped = requirements(VENDORS, { nvidia: { fields: { DCGM_FI_DEV_FB_USED_BYTES: ['memUsedGB', 1 / 1073741824] } } });
  assert.ok(mapped.find(q => q.check === 'memory').fields.includes('DCGM_FI_DEV_FB_USED_BYTES'));
  const only = csv('DCGM_FI_DEV_FB_USED_BYTES, gauge, bytes');
  assert.equal(check(run([['m.csv', only]]), 'memory').status, 'blind');
  assert.equal(check(run([['m.csv', only]], { mappings: { nvidia: { fields: { DCGM_FI_DEV_FB_USED_BYTES: ['memUsedGB', 1] } } } }), 'memory').status, 'covered');
});

test('a full list covers every check; the trimmed example leaves six blind', () => {
  const full = run([['full.csv', FULL]]);
  assert.equal(full.summary.blind, 0);
  assert.equal(full.summary.errors + full.summary.warnings, 0, collectorsText(full));
  const r = collectors({ files: [ex('custom-counters.csv')] });
  assert.deepEqual(r.checks.filter(c => c.status === 'blind').map(c => c.check).sort(), ['ecc', 'hbmTemperature', 'interconnect', 'pcie', 'rowRemap', 'throttle']);
  assert.ok(r.findings.filter(f => f.rule === 'blind-check').every(f => f.severity === 'warning' && /no data, not healthy/.test(f.message)));
  assert.equal(r.summary.errors, 0);
  assert.equal(r.findings.filter(f => f.rule === 'retired').length, 2);
  assert.ok(r.findings.every(f => f.rule !== 'retired' || f.severity === 'warning'), 'version unknown: a warning');
  assert.deepEqual(r.findings.filter(f => f.rule === 'old-name').map(f => f.field), ['DCGM_FI_PROF_PCIE_TX_BYTES']);
});

test('no XID is an error: no hard fault is ever seen', () => {
  const r = run([['nox.csv', csv('DCGM_FI_DEV_GPU_TEMP, gauge, t')]]);
  const f = r.findings.find(x => x.rule === 'blind-check' && x.check === 'faults');
  assert.equal(f.severity, 'error');
  assert.match(f.message, /drained or quarantined/);
  assert.match(f.fix, /DCGM_FI_DEV_XID_ERRORS/);
});

test('label-type lines do not count as collected; duplicates are flagged', () => {
  const r = run([['l.csv', csv('DCGM_FI_DEV_XID_ERRORS, label, as a label', 'DCGM_FI_DEV_GPU_TEMP, gauge, t', 'DCGM_FI_DEV_GPU_TEMP, gauge, again')]]);
  assert.equal(check(r, 'faults').status, 'blind');
  const d = r.findings.find(f => f.rule === 'duplicate');
  assert.equal(d.field, 'DCGM_FI_DEV_GPU_TEMP');
  assert.match(d.message, /lines 2 and 3/);
});

test('retired PCIe fields: error at 4.8.4 and later, warning before or unknown, --exporter-version forces', () => {
  const list = csv('DCGM_FI_DEV_XID_ERRORS, gauge, x', 'DCGM_FI_DEV_PCIE_RX_THROUGHPUT, counter, old');
  const sev = o => run([['p.csv', list]], o).findings.find(f => f.rule === 'retired');
  assert.equal(sev({}).severity, 'warning');
  assert.match(sev({}).message, /version is unknown/);
  assert.equal(sev({ exporterVersion: '4.8.4' }).severity, 'error');
  assert.equal(sev({ exporterVersion: '4.10' }).severity, 'error');
  const before = sev({ exporterVersion: '4.8.3' });
  assert.equal(before.severity, 'warning');
  assert.match(before.message, /works on 4\.8\.3.*once it is upgraded/);
  assert.equal(sev({}).fix.includes(RETIRED.DCGM_FI_DEV_PCIE_RX_THROUGHPUT), true);
  assert.throws(() => run([['p.csv', list]], { exporterVersion: 'latest' }), UsageError);
});

test('image tags: <dcgm>-<exporter>[-variant], digests, and versions', () => {
  assert.deepEqual(exporterVersion('nvcr.io/nvidia/k8s/dcgm-exporter:4.6.1-4.8.4-distroless'), [4, 8, 4]);
  assert.deepEqual(exporterVersion('nvcr.io/nvidia/k8s/dcgm-exporter:4.5.1-4.8.0-ubuntu22.04@sha256:abc'), [4, 8, 0]);
  assert.equal(exporterVersion('nvcr.io/nvidia/k8s/dcgm-exporter:latest'), null);
  assert.equal(exporterVersion('registry:5000/dcgm-exporter'), null);
  assert.equal(exporterVersion(null), null);
  assert.deepEqual(parseVersion('v4.10'), [4, 10, 0]);
  assert.equal(parseVersion('4'), null);
});

test('the example: a ConfigMap list mounted by subPath, a preset, Kubernetes mode, and a scrape without profiling', () => {
  const r = collectors({ files: [ex('dcgm-exporter.yaml')], scrapes: [ex('dcgm-exporter-dc1.prom')] });
  const [dc1, neo] = r.exporters;
  assert.equal(dc1.version, '4.8.4');
  assert.equal(dc1.source, 'ConfigMap gpu-monitoring/dcgm-collectors fleet-counters.csv');
  assert.equal(dc1.kubernetes, true);
  assert.equal(dc1.kubernetesFrom, 'DCGM_EXPORTER_KUBERNETES');
  assert.equal(neo.preset, 'default-counters.csv');
  assert.equal(neo.collectors, '/etc/dcgm-exporter/default-counters.csv');
  assert.equal(neo.kubernetes, false);
  assert.equal(r.sources[0].usedBy[0], dc1.id);
  assert.ok(!r.sources[0].collected.includes('DCGM_FI_DRIVER_VERSION'), 'a label is not a series');
  // retired field on a 4.8.4 exporter: the exporter does not start
  assert.equal(r.findings.find(f => f.rule === 'retired').severity, 'error');
  // the profiling fields are listed but not exported: utilization is blind in practice
  const u = check(r, 'utilization');
  assert.equal(u.status, 'not-exported');
  assert.equal(u.notExported.length, 3);
  const ne = r.findings.find(f => f.rule === 'not-exported');
  assert.equal(ne.severity, 'error');
  assert.match(ne.message, /DCP support/);
  assert.deepEqual(rules(r).sort(), ['error:not-exported', 'error:retired', 'info:preset', 'warning:no-pod-attribution']);
  assert.match(collectorsText(r), /utilization\s+not-exported/);
  assert.match(collectorsText(r), /Kubernetes mode off/);
});

test('a field listed but exported under another name: the check is blind, with the name the scrape has (a unit suffix, a near spelling)', () => {
  const scrape = '# TYPE DCGM_FI_DEV_GPU_TEMP_CELSIUS gauge\nDCGM_FI_DEV_GPU_TEMP_CELSIUS{gpu="0"} 40\nDCGM_FI_DEV_XID_ERRORS{gpu="0"} 0\nDCGM_FI_DEV_MEMORY_TEMP{gpu="0"} 30\n';
  const r = collectors({ files: [{ file: 'a.csv', text: csv('DCGM_FI_DEV_GPU_TEMP, gauge, t', 'DCGM_FI_DEV_MEMORY_TEMP, gauge, m', 'DCGM_FI_DEV_XID_ERRORS, gauge, x') }], scrapes: [{ file: 's.prom', text: scrape }] });
  const t = check(r, 'temperature');
  assert.equal(t.status, 'not-exported');
  const f = r.findings.find(x => x.rule === 'not-exported');
  assert.match(f.message, /the scrape has DCGM_FI_DEV_GPU_TEMP_CELSIUS/);
  assert.match(f.fix, /ingest\.mappings\.nvidia\.fields/);
  const r1 = collectors({ files: [{ file: 'a.csv', text: csv('DCGM_FI_DEV_POWER_USAGE, gauge, p', 'DCGM_FI_DEV_XID_ERRORS, gauge, x') }], scrapes: [{ file: 's.prom', text: 'DCGM_FI_DEV_POWER_USAGES{gpu="0"} 1\nDCGM_FI_DEV_XID_ERRORS 0\n' }] });
  assert.match(r1.findings.find(x => x.rule === 'not-exported').message, /the scrape has DCGM_FI_DEV_POWER_USAGES/);
  // a check with one field exported and one not: still covered, the missing one is a warning
  const r2 = collectors({ files: [{ file: 'b.csv', text: csv('DCGM_FI_DEV_ECC_SBE_AGG_TOTAL, counter, s', 'DCGM_FI_DEV_ECC_DBE_AGG_TOTAL, counter, d', 'DCGM_FI_DEV_XID_ERRORS, gauge, x') }],
    scrapes: [{ file: 's.prom', text: 'DCGM_FI_DEV_ECC_DBE_AGG_TOTAL{gpu="0"} 0\nDCGM_FI_DEV_XID_ERRORS{gpu="0"} 0\n' }] });
  assert.equal(check(r2, 'ecc').status, 'covered');
  assert.equal(r2.findings.find(x => x.rule === 'not-exported').severity, 'warning');
});

const ds = ({ image = 'nvcr.io/nvidia/k8s/dcgm-exporter:4.6.1-4.8.4-distroless', args, env, mounts, volumes, command } = {}) => ({
  apiVersion: 'apps/v1', kind: 'DaemonSet', metadata: { name: 'dcgm', namespace: 'mon' },
  spec: { template: { spec: { containers: [{ name: 'exp', image, ...(command ? { command } : {}), ...(args ? { args } : {}), ...(env ? { env } : {}), ...(mounts ? { volumeMounts: mounts } : {}) }, { name: 'sidecar', image: 'busybox' }], ...(volumes ? { volumes } : {}) } } },
});
const cm = (name, data) => ({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name, namespace: 'mon' }, data });
const docs = (...d) => JSON.stringify({ kind: 'List', items: d });

test('resolution: flags, env, directory mounts, items remaps, a given CSV by name, a missing file', () => {
  const list = csv('DCGM_FI_DEV_XID_ERRORS, gauge, x');
  // --collectors=PATH and a whole-directory ConfigMap mount
  let r = run([['m.json', docs(cm('c', { 'mine.csv': list }), ds({ args: ['--collectors=/etc/custom/mine.csv', '-k'], mounts: [{ name: 'v', mountPath: '/etc/custom/' }], volumes: [{ name: 'v', configMap: { name: 'c' } }] }))]]);
  assert.equal(r.exporters[0].source, 'ConfigMap mon/c mine.csv');
  assert.equal(r.exporters[0].kubernetesFrom, 'flag');
  assert.equal(r.exporters.length, 1, 'the sidecar is not an exporter');
  // env DCGM_EXPORTER_COLLECTORS and a ConfigMap items remap (key → another file name)
  r = run([['m.json', docs(cm('c', { 'k.csv': list }), ds({ env: [{ name: 'DCGM_EXPORTER_COLLECTORS', value: '/etc/x/renamed.csv' }, { name: 'DCGM_EXPORTER_KUBERNETES', value: '1' }],
    mounts: [{ name: 'v', mountPath: '/etc/x' }], volumes: [{ name: 'v', configMap: { name: 'c', items: [{ key: 'k.csv', path: 'renamed.csv' }] } }] }))]]);
  assert.equal(r.exporters[0].source, 'ConfigMap mon/c k.csv');
  assert.equal(r.exporters[0].kubernetes, true);
  // -f with a path matched to a CSV given on its own; -k=false turns it off
  r = run([['m.json', docs(ds({ command: ['/usr/bin/dcgm-exporter', '-f /etc/dcgm-exporter/site.csv'], args: ['-k=false'] }))], ['site.csv', list]]);
  assert.equal(r.exporters[0].source, 'site.csv');
  assert.equal(r.exporters[0].kubernetes, false);
  assert.ok(rules(r).includes('warning:no-pod-attribution'));
  // a path nothing given provides: coverage unknown, not complete
  r = run([['m.json', docs(ds({ args: ['-f', '/opt/lists/x.csv', '-k'] }))]]);
  assert.equal(r.exporters[0].source, null);
  assert.equal(r.findings.find(f => f.rule === 'source-missing').severity, 'warning');
  assert.match(r.findings.find(f => f.rule === 'source-missing').message, /unknown, not complete/);
  // a preset path outside /etc/dcgm-exporter is not the preset
  r = run([['m.json', docs(ds({ args: ['-f', '/tmp/default-counters.csv', '-k'] }))]]);
  assert.ok(rules(r).includes('warning:source-missing'));
});

test('the v1 YAML config: inline fields, metrics.file, and an explicit --collectors that overrides it', () => {
  const cfgInline = 'version: 1\nmetrics:\n  fields:\n    - name: DCGM_FI_DEV_XID_ERRORS\n      prometheusType: gauge\n      help: x\n    - name: DCGM_FI_DEV_GPU_TEMP\n      prometheusType: histogram\n      help: t\n    - prometheusType: gauge\n';
  let r = run([['m.json', docs(cm('cfg', { 'config.yaml': cfgInline }), ds({ args: ['--config-file', '/cfg/config.yaml', '-k'], mounts: [{ name: 'v', mountPath: '/cfg' }], volumes: [{ name: 'v', configMap: { name: 'cfg' } }] }))]]);
  assert.equal(r.exporters[0].source, 'ConfigMap mon/cfg config.yaml');
  assert.equal(check(r, 'faults').status, 'covered');
  assert.deepEqual(rules(r).filter(x => x.startsWith('error')).sort(), ['error:bad-type', 'error:malformed']);
  // a standalone config file pointing at a CSV given by name
  r = run([['config.yaml', 'version: 1\nmetrics:\n  file: /etc/dcgm-exporter/fleet.csv\ncollection:\n  interval: 30s\n'], ['m.json', docs(ds({ env: [{ name: 'DCGM_EXPORTER_CONFIG_FILE', value: '/etc/dcgm-exporter/config.yaml' }, { name: 'DCGM_EXPORTER_KUBERNETES', value: 'true' }] }))], ['fleet.csv', FULL]]);
  assert.equal(r.exporters[0].source, 'fleet.csv');
  assert.match(r.exporters[0].via, /metrics\.file/);
  // --config-file not given
  r = run([['m.json', docs(ds({ args: ['--config-file', '/nowhere.yaml', '-k'] }))]]);
  assert.match(r.findings.find(f => f.rule === 'source-missing').message, /config file \/nowhere\.yaml was not given/);
  // a schema version not documented: reported, not read
  r = run([['v2.yaml', 'version: 2\nmetrics:\n  collections: []\n']]);
  assert.deepEqual(rules(r), ['info:unsupported-config']);
  assert.equal(r.checks.length, 0);
});

test('--configmap-data names the ConfigMap; a missing one is reported', () => {
  const list = csv('DCGM_FI_DEV_XID_ERRORS, gauge, x');
  let r = run([['m.json', docs(cm('dcgm-metrics', { 'metrics.csv': list }), ds({ args: ['--configmap-data', 'mon:dcgm-metrics', '-k'] }))]]);
  assert.equal(r.exporters[0].source, 'ConfigMap mon/dcgm-metrics metrics.csv');
  r = run([['m.json', docs(ds({ env: [{ name: 'DCGM_EXPORTER_CONFIGMAP_DATA', value: 'mon:absent' }, { name: 'DCGM_EXPORTER_KUBERNETES', value: 'true' }] }))]]);
  assert.match(r.findings.find(f => f.rule === 'source-missing').message, /ConfigMap absent was not given/);
});

test('inputs: YAML streams, JSON, Lists; usage errors for scrapes, empty files and files with nothing to read', () => {
  const y = loadFile(fs.readFileSync(EX('dcgm-exporter.yaml'), 'utf8'), 'x.yaml');
  assert.equal(y.sources.length, 1);
  assert.equal(y.exporters.length, 2);
  assert.throws(() => loadFile('# HELP DCGM_FI_DEV_GPU_TEMP t\n# TYPE DCGM_FI_DEV_GPU_TEMP gauge\nDCGM_FI_DEV_GPU_TEMP 1\n', 's.prom'), /give it with --scrape/);
  assert.throws(() => loadFile('  \n', 'e.csv'), /empty/);
  assert.throws(() => loadFile('kind: Service\nmetadata:\n  name: x\n', 'svc.yaml'), /no collector list/);
  assert.throws(() => loadFile('{"kind":"Deployment","spec":{"template":{"spec":{"containers":[{"name":"web","image":"nginx"}]}}}}', 'd.json'), /no dcgm-exporter container/);
  assert.throws(() => collectors({ files: [] }), UsageError);
  // a Pod works too
  const pod = loadFile(JSON.stringify({ kind: 'Pod', metadata: { name: 'p' }, spec: { containers: [{ name: 'e', image: 'dcgm-exporter:4.6.1-4.8.4' }] } }), 'p.json');
  assert.equal(pod.exporters[0].workload, 'Pod/p');
});

test('CLI: text, --json, --fail exits 3 on errors, usage errors exit 2', () => {
  const t = cli([EX('custom-counters.csv')]);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /6 checks blind/);
  const j = cli([EX('dcgm-exporter.yaml'), '--scrape', EX('dcgm-exporter-dc1.prom'), '--json']);
  const o = JSON.parse(j.stdout);
  assert.equal(o.kind, 'gpu-health.collectors');
  assert.equal(o.summary.errors, 2);
  assert.equal(cli([EX('dcgm-exporter.yaml'), '--scrape', EX('dcgm-exporter-dc1.prom'), '--fail']).status, 3);
  assert.equal(cli([EX('custom-counters.csv'), '--fail']).status, 0, 'warnings only');
  assert.equal(cli([EX('custom-counters.csv'), '--exporter-version', '4.8.4', '--fail']).status, 3);
  assert.equal(cli([]).status, 2);
  assert.equal(cli([EX('dcgm-exporter-dc1.prom')]).status, 2);
  assert.equal(cli([EX('custom-counters.csv'), '--scrape']).status, 2);
  assert.equal(cli([EX('custom-counters.csv'), '--exporter-version']).status, 2);
  assert.equal(cli(['/does/not/exist.csv']).status, 2);
  // a config file's ingest.mappings count
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collectors-'));
  fs.writeFileSync(path.join(dir, 'cfg.json'), JSON.stringify({ ingest: { mappings: { nvidia: { fields: { DCGM_FI_DEV_FB_USED_BYTES: ['memUsedGB', 1 / 1073741824] } } } } }));
  fs.writeFileSync(path.join(dir, 'l.csv'), csv('DCGM_FI_DEV_FB_USED_BYTES, gauge, b', 'DCGM_FI_DEV_XID_ERRORS, gauge, x'));
  const m = JSON.parse(cli([path.join(dir, 'l.csv'), '--config', path.join(dir, 'cfg.json'), '--json']).stdout);
  assert.equal(m.checks.find(c => c.check === 'memory').status, 'covered');
});
