import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { amdOperator, amdOperatorText, tagVersion, driverScheme, durationS, readFiles, SOURCES } from '../src/amd-operator.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FX = f => path.join(ROOT, 'tests', 'fixtures', 'amd-operator', f);
const load = f => ({ file: f, text: fs.readFileSync(f, 'utf8') });
const FIXTURES = ['deviceconfigs.yaml', 'exporter-configs.yaml', 'nodes.json'].map(FX);
const cli = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'gpu-health.mjs'), 'amd-operator', ...args], { encoding: 'utf8' });
const rules = r => r.findings.map(f => f.rule).sort();
const pick = (r, rule) => r.findings.filter(f => f.rule === rule);

// one DeviceConfig; spec given as an object
const dc = (name, spec, ns = 'kube-amd-gpu') => ({ file: `${name}.json`, text: JSON.stringify({ apiVersion: 'amd.com/v1alpha1', kind: 'DeviceConfig', metadata: { name, namespace: ns }, spec }) });
const cm = (name, cfg, ns = 'kube-amd-gpu') => ({ file: `${name}-cm.json`, text: JSON.stringify({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name, namespace: ns }, data: { 'config.json': JSON.stringify(cfg) } }) });
const nodes = (...ns) => ({ file: 'nodes.json', text: JSON.stringify({ kind: 'NodeList', items: ns.map(([name, labels, kubelet = 'v1.34.1']) => ({ kind: 'Node', metadata: { name, labels }, status: { nodeInfo: { kubeletVersion: kubelet } } })) }) });
const run = (files, k8sVersion = null) => amdOperator({ files, k8sVersion });

test('helpers: tags, driver schemes, durations', () => {
  assert.deepEqual(tagVersion('rocm/k8s-gpu-dra-driver:v1.0.1'), [1, 0, 1]);
  assert.deepEqual(tagVersion('registry.example.com:5000/rocm/device-metrics-exporter:v1.5.5'), [1, 5, 5]);
  assert.equal(tagVersion('rocm/k8s-gpu-dra-driver:latest'), null);
  assert.equal(tagVersion('rocm/k8s-gpu-dra-driver'), null);
  assert.equal(tagVersion('rocm/k8s-gpu-dra-driver@sha256:abc'), null);
  assert.equal(tagVersion(undefined), null);
  assert.deepEqual(driverScheme('30.20.1'), { kind: 'amdgpu', n: [30, 20, 1] });
  assert.deepEqual(driverScheme('6.4.1'), { kind: 'rocm', n: [6, 4, 1] });
  assert.equal(driverScheme('latest').kind, 'unknown');
  assert.equal(durationS('30s'), 30);
  assert.equal(durationS('23h10m15s'), 83415);
  assert.equal(durationS('1d'), 86400);
  assert.equal(durationS('500ms'), 0.5);
  assert.equal(durationS('30'), null);
  assert.equal(durationS('soon'), null);
  assert.ok(Object.values(SOURCES).every(u => u.startsWith('https://instinct.docs.amd.com/')));
});

test('the fixture fleet: two DeviceConfigs, their exporter configs and nodes', () => {
  const r = run(FIXTURES.map(load));
  assert.deepEqual(r.summary, { deviceConfigs: 2, exporterConfigs: 2, nodes: 5, errors: 6, warnings: 3, infos: 3, ok: false });
  assert.deepEqual(rules(r), ['anr-high-resolution', 'anr-requirements', 'anr-requirements', 'anr-unvalidated-platform', 'dra-driver-too-old', 'dra-kubernetes', 'dra-with-device-plugin',
    'driver-version-scheme', 'exporter-fast-period', 'exporter-kfd-label', 'exporter-polling-rate', 'exporter-slow-period']);
  assert.deepEqual(r.deviceConfigs.map(d => [d.name, d.nodes]), [['mi300', ['mi300-a', 'mi300-b']], ['mi350p', ['pcie-a', 'pcie-b']]]);
  assert.deepEqual(r.deviceConfigs[1].products, ['AMD_Instinct_MI350P', 'AMD_Radeon_Graphics']);
  assert.ok(r.exporterConfigs.every(c => c.linked));
  assert.equal(pick(r, 'dra-driver-too-old')[0].severity, 'error');
  assert.match(pick(r, 'dra-kubernetes')[0].setting, /1\.33 \(the oldest selected node's kubelet\)/);
  // errors first, then by where
  assert.deepEqual([...new Set(r.findings.map(f => f.severity))], ['error', 'warning', 'info']);
  const text = amdOperatorText(r);
  assert.match(text, /amd-operator: 2 DeviceConfigs, 2 exporter configs, 5 nodes/);
  assert.match(text, /6 errors, 3 warnings, 3 info/);
});

test('DRA driver and device plugin', () => {
  assert.equal(pick(run([dc('a', { draDriver: { enable: true, image: 'rocm/k8s-gpu-dra-driver:v1.0.1' }, devicePlugin: { enableDevicePlugin: true } })]), 'dra-with-device-plugin')[0].severity, 'error');
  assert.equal(pick(run([dc('a', { draDriver: { enable: true, image: 'rocm/k8s-gpu-dra-driver:v1.0.1' } })]), 'dra-with-device-plugin')[0].severity, 'warning');
  assert.deepEqual(rules(run([dc('a', { draDriver: { enable: true, image: 'rocm/k8s-gpu-dra-driver:v1.0.1' }, devicePlugin: { enableDevicePlugin: false } })])), []);
  // the device plugin alone is fine
  assert.deepEqual(rules(run([dc('a', { devicePlugin: { enableDevicePlugin: true } })])), []);
});

test('DRA driver version against the amdgpu release', () => {
  const base = { devicePlugin: { enableDevicePlugin: false } };
  const old = { ...base, draDriver: { enable: true, image: 'rocm/k8s-gpu-dra-driver:v1.0.0' } };
  assert.equal(pick(run([dc('a', { ...old, driver: { enable: true, version: '31.40' } })]), 'dra-driver-too-old')[0].severity, 'error');
  assert.equal(pick(run([dc('a', { ...old, driver: { enable: true, version: '31.60.2' } })]), 'dra-driver-too-old')[0].severity, 'error');
  // an older driver: a warning for the next upgrade
  assert.equal(pick(run([dc('a', { ...old, driver: { enable: true, version: '30.20.1' } })]), 'dra-driver-too-old')[0].severity, 'warning');
  // an inbox driver: version unknown
  const inbox = pick(run([dc('a', { ...old, driver: { enable: false } })]), 'dra-driver-too-old')[0];
  assert.equal(inbox.severity, 'warning');
  assert.match(inbox.message, /does not install/);
  // unpinned
  assert.equal(pick(run([dc('a', { ...base, draDriver: { enable: true }, driver: { enable: true, version: '31.40' } })]), 'dra-driver-unpinned')[0].severity, 'warning');
  assert.equal(pick(run([dc('a', { ...base, draDriver: { enable: true, image: 'rocm/k8s-gpu-dra-driver:latest' } })]), 'dra-driver-unpinned')[0].severity, 'info');
  assert.deepEqual(rules(run([dc('a', { ...base, draDriver: { enable: true, image: 'rocm/k8s-gpu-dra-driver:v1.0.1' }, driver: { enable: true, version: '31.40' } })])), []);
});

test('DRA and the Kubernetes version', () => {
  const s = { devicePlugin: { enableDevicePlugin: false }, draDriver: { enable: true, image: 'rocm/k8s-gpu-dra-driver:v1.0.1' }, selector: { gpu: 'amd' } };
  assert.equal(pick(run([dc('a', s), nodes(['n1', { gpu: 'amd' }, 'v1.31.9'], ['n2', { gpu: 'amd' }, 'v1.34.0'])]), 'dra-kubernetes')[0].severity, 'error');
  assert.equal(pick(run([dc('a', s), nodes(['n1', { gpu: 'amd' }, 'v1.32.1'])]), 'dra-kubernetes')[0].severity, 'info');
  assert.deepEqual(pick(run([dc('a', s), nodes(['n1', { gpu: 'amd' }, 'v1.34.1'])]), 'dra-kubernetes'), []);
  // nodes that the selector does not pick do not count
  assert.deepEqual(pick(run([dc('a', s), nodes(['n1', { gpu: 'other' }, 'v1.30.0'])]), 'dra-kubernetes'), []);
  // --k8s-version wins over the nodes
  const k = pick(run([dc('a', s), nodes(['n1', { gpu: 'amd' }, 'v1.34.1'])], '1.31'), 'dra-kubernetes')[0];
  assert.equal(k.severity, 'error');
  assert.match(k.setting, /--k8s-version/);
  assert.throws(() => run([dc('a', s)], 'soon'), /--k8s-version takes/);
});

test('driver version scheme', () => {
  assert.equal(pick(run([dc('a', { driver: { enable: true, version: '7.2' } })]), 'driver-version-scheme').length, 1);
  assert.equal(pick(run([dc('a', { driver: { enable: true, version: '6.4.1' } })]), 'driver-version-scheme').length, 0);
  assert.equal(pick(run([dc('a', { driver: { enable: true, version: '30.20' } })]), 'driver-version-scheme').length, 0);
  // not installed by the operator: the version is not used
  assert.equal(pick(run([dc('a', { driver: { enable: false, version: '7.2' } })]), 'driver-version-scheme').length, 0);
});

test('auto node remediation: platforms, high-resolution mode, requirements', () => {
  const s = { remediationWorkflow: { enable: true }, selector: { pool: 'p' }, metricsExporter: { enable: true, config: { name: 'cfg' } } };
  const r = run([dc('a', s), nodes(['x', { pool: 'p', 'amd.com/gpu.product-name': 'AMD_Instinct_MI355X_OAM' }]), cm('cfg', { GPUConfig: {} })]);
  assert.deepEqual(rules(r), ['anr-requirements']);
  const p = run([dc('a', s), nodes(['x', { pool: 'p', 'amd.com/gpu.product-name': 'AMD_Instinct_MI350P' }]), cm('cfg', { GPUConfig: {} })]);
  assert.deepEqual(rules(p), ['anr-requirements', 'anr-unvalidated-platform']);
  const hr = run([dc('a', s), cm('cfg', { CommonConfig: { HighResolution: { FastPeriodSecs: 1 } } })]);
  assert.deepEqual(rules(hr), ['anr-high-resolution', 'anr-requirements']);
  // high resolution switched off explicitly
  assert.deepEqual(rules(run([dc('a', s), cm('cfg', { CommonConfig: { HighResolution: { Enable: false, FastPeriodSecs: 1 } } })])), ['anr-requirements']);
  // a ConfigMap of the same name in another namespace is not the one it loads
  const other = run([dc('a', s), cm('cfg', { CommonConfig: { HighResolution: { FastPeriodSecs: 1 } } }, 'elsewhere')]);
  assert.deepEqual(rules(other), ['anr-requirements', 'exporter-config-not-given', 'exporter-high-res-health']);
});

test('exporter configs', () => {
  const f = cfg => rules(run([cm('c', cfg)]));
  assert.deepEqual(f({ CommonConfig: { HighResolution: { FastPeriodMs: 10 } } }), ['exporter-high-res-health']);
  assert.deepEqual(f({ CommonConfig: { HighResolution: { FastPeriodMs: 5 } } }), ['exporter-fast-period', 'exporter-high-res-health']);
  assert.deepEqual(f({ CommonConfig: { HighResolution: { FastPeriodSecs: 90 } } }), ['exporter-fast-period', 'exporter-high-res-health']);
  assert.deepEqual(f({ CommonConfig: { HighResolution: { FastPeriodSecs: 1, SlowPeriodSecs: 5 } } }), ['exporter-high-res-health', 'exporter-slow-period']);
  assert.deepEqual(f({ CommonConfig: { HealthService: { PollingRate: '1h' } } }), []);
  assert.deepEqual(f({ CommonConfig: { HealthService: { PollingRate: '2d' } } }), ['exporter-polling-rate']);
  assert.deepEqual(f({ HealthService: { PollingRate: 'often' } }), ['exporter-polling-rate']);
  // FastPeriodMs on nodes that are not MI3xx
  const s = { metricsExporter: { enable: true, config: { name: 'c' } }, selector: { pool: 'p' } };
  const r = run([dc('a', s), cm('c', { CommonConfig: { HighResolution: { FastPeriodMs: 100 } } }), nodes(['n', { pool: 'p', 'amd.com/gpu.product-name': 'AMD_Radeon_Graphics' }])]);
  assert.deepEqual(rules(r), ['exporter-high-res-health', 'exporter-high-res-platform']);
  // a plain config.json file
  const plain = run([{ file: 'config.json', text: JSON.stringify({ GPUConfig: { Labels: ['GPU_ID'] } }) }]);
  assert.equal(plain.exporterConfigs[0].linked, false);
  assert.equal(plain.findings.length, 0);
});

test('KFD_PROCESS_ID before an exporter upgrade past v1.5.0', () => {
  const s = img => ({ metricsExporter: { enable: true, image: img, config: { name: 'c' } } });
  assert.equal(pick(run([dc('a', s('rocm/device-metrics-exporter:v1.4.2')), cm('c', { GPUConfig: { Labels: ['GPU_ID'] } })]), 'exporter-kfd-label').length, 1);
  assert.equal(pick(run([dc('a', s('rocm/device-metrics-exporter:v1.4.2')), cm('c', { GPUConfig: { Labels: ['GPU_ID', 'KFD_PROCESS_ID'] } })]), 'exporter-kfd-label').length, 0);
  assert.equal(pick(run([dc('a', s('rocm/device-metrics-exporter:v1.5.0')), cm('c', { GPUConfig: { Labels: ['GPU_ID'] } })]), 'exporter-kfd-label').length, 0);
  // config not given: still a warning, and it says so
  const ng = run([dc('a', s('rocm/device-metrics-exporter:v1.3.1'))]);
  assert.match(pick(ng, 'exporter-kfd-label')[0].setting, /config not given/);
  assert.equal(pick(ng, 'exporter-config-not-given').length, 1);
  // exporter off: nothing
  assert.deepEqual(rules(run([dc('a', { metricsExporter: { enable: false, image: 'rocm/device-metrics-exporter:v1.3.1', config: { name: 'c' } } })])), []);
});

test('driver 31.60 with profiler metrics on MI350P', () => {
  const s = { driver: { enable: true, version: '31.60.0' }, metricsExporter: { enable: true, config: { name: 'c' } }, selector: { pool: 'p' } };
  const n = nodes(['n', { pool: 'p', 'amd.com/gpu.product-name': 'AMD_Instinct_MI350P' }]);
  assert.equal(pick(run([dc('a', s), n, cm('c', { GPUConfig: {} })]), 'profiler-mi350p-driver').length, 1);
  assert.equal(pick(run([dc('a', s), n, cm('c', { GPUConfig: {}, ProfilerMetrics: { all: false } })]), 'profiler-mi350p-driver').length, 0);
  assert.equal(pick(run([dc('a', { ...s, driver: { enable: true, version: '31.50' } }), n, cm('c', { GPUConfig: {} })]), 'profiler-mi350p-driver').length, 0);
});

test('inputs: errors, Lists, YAML ConfigMaps with bad JSON', () => {
  assert.throws(() => readFiles([{ file: 'e.yaml', text: '' }]), /empty/);
  assert.throws(() => readFiles([{ file: 's.yaml', text: 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: s\n' }]), /no DeviceConfig/);
  assert.throws(() => readFiles([{ file: 'b.json', text: '{bad' }]), /not JSON or YAML/);
  assert.throws(() => readFiles([{ file: 'c.yaml', text: 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c\ndata:\n  config.json: "{not json"\n' }]), /is not JSON/);
  // a DeviceConfig with another API group is not read
  assert.throws(() => readFiles([{ file: 'x.json', text: JSON.stringify({ apiVersion: 'example.com/v1', kind: 'DeviceConfig', metadata: { name: 'x' } }) }]), /no DeviceConfig/);
  assert.throws(() => amdOperator({ files: [] }), /give one or more/);
  // a byte order mark
  assert.equal(readFiles([{ file: 'bom.json', text: '\uFEFF' + JSON.stringify({ GPUConfig: {} }) }]).exporterConfigs.length, 1);
  // no nodes: the scope says what was skipped
  assert.match(run([dc('a', {})]).scope, /No Node was given/);
});

test('CLI: text, JSON, --fail and usage errors', () => {
  const t = cli(...FIXTURES);
  assert.equal(t.status, 0);
  assert.match(t.stdout, /ERROR {3}dra-with-device-plugin/);
  const j = cli(...FIXTURES, '--json');
  const r = JSON.parse(j.stdout);
  assert.equal(r.kind, 'gpu-health.amd-operator');
  assert.equal(r.summary.errors, 6);
  assert.equal(cli(...FIXTURES, '--fail').status, 3);
  assert.equal(cli(FX('nodes.json'), '--fail').status, 0);
  assert.equal(cli(FX('deviceconfigs.yaml'), '--k8s-version', '1.31', '--json').status, 0);
  assert.equal(cli().status, 2);
  assert.equal(cli(FX('deviceconfigs.yaml'), '--k8s-version').status, 2);
  assert.equal(cli(FX('deviceconfigs.yaml'), '--k8s-version', 'x').status, 2);
  assert.equal(cli(path.join(ROOT, 'no-such-file.yaml')).status, 2);
});
