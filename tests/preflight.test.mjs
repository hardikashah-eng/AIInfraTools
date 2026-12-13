// aiinfra preflight: can a cluster take the chart, before aiinfra up k8s? The mixed fixture is a made-up cluster with
// NVIDIA, AMD, Intel Gaudi and AWS Trainium nodes (tests/fixtures/preflight/mixed/README.md); the other cases change
// one thing about it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as P from '../bin/preflight.mjs';
import { parseYaml } from '../inference-ops/src/cli.mjs';
import { TOOLS } from '../bin/aiinfra.mjs';
import { CATALOG } from '../mcp/catalog.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIXED = path.join(ROOT, 'tests/fixtures/preflight/mixed');
const load = f => JSON.parse(fs.readFileSync(path.join(MIXED, f), 'utf8'));
// the mixed cluster in memory, with any reader replaced
function mem(over = {}) {
  const base = P.dirCluster(MIXED);
  const lists = { nodes: load('nodes.json').items, storageclasses: load('storageclasses.json').items, csidrivers: load('csidrivers.json').items, clusterroles: load('clusterroles.json').items, daemonsets: load('daemonsets.json').items, ...(over.lists || {}) };
  return { source: 'test', version: over.version || base.version, list: k => ({ items: lists[k] }), namespace: over.namespace || (() => load('namespace.json')), canI: over.canI || base.canI };
}
const byId = (r, id) => r.checks.find(c => c.id === id);
const run = (cluster, o = {}) => P.preflight(cluster, { namespace: 'ai', ...o });

test('the mixed cluster: ready but for the namespace\'s pod security, with Gaudi and Trainium missing from fleetops', () => {
  const r = run(mem());
  assert.equal(r.ok, false); assert.equal(r.mode, 'hub');
  assert.deepEqual(r.checks.filter(c => c.status === 'fail').map(c => c.id), ['pod-security']);
  assert.match(byId(r, 'pod-security').title, /enforces pod security "baseline"/);
  for (const id of ['cluster', 'permissions', 'storage', 'capacity', 'release', 'accelerators:nvidia', 'accelerators:amd']) assert.equal(byId(r, id).status, 'ok', id);
  const v = Object.fromEntries(r.vendors.map(x => [x.vendor, x]));
  assert.deepEqual(Object.keys(v), ['nvidia', 'amd', 'gaudi', 'neuron']);
  assert.deepEqual([v.nvidia.devices, v.amd.devices, v.gaudi.devices, v.neuron.devices], [16, 16, 16, 16], 'Neuron counts devices, not NeuronCores');
  assert.deepEqual(v.nvidia.kinds, ['NVIDIA-H100-80GB-HBM3']); assert.deepEqual(v.amd.kinds, ['AMD_Instinct_MI300X_OAM']);
  assert.equal(v.nvidia.collected, true); assert.equal(v.amd.collected, true);
  assert.equal(v.gaudi.collected, false); assert.match(v.gaudi.why, /drops its series \(habanalabs_…/);
  assert.equal(v.neuron.collected, null); assert.match(v.neuron.why, /no Neuron Monitor/);
  assert.equal(v.gaudi.nodeAgent.missed.length, 2); assert.match(v.gaudi.nodeAgent.missed[0].why, /node affinity/);
  assert.equal(v.nvidia.nodeAgent.reaches, 2);
  assert.equal(byId(r, 'accelerators:gaudi').status, 'warn'); assert.equal(byId(r, 'accelerators:neuron').status, 'warn');
  assert.ok(!JSON.stringify(r.vendors).includes('"labels"'), 'node labels are not repeated in the output');
});

test('the nodeAgent values it prints reach the nodes it missed, and keep the chart\'s own entries', () => {
  const r = run(mem());
  const vals = parseYaml(r.nodeAgentValues);
  const terms = vals.nodeAgent.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms;
  const chart = P.chartValues();
  const chartTerms = chart.nodeAgent.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms;
  assert.deepEqual(terms.slice(0, chartTerms.length), chartTerms, 'the chart\'s terms first: helm replaces lists');
  assert.deepEqual(terms.at(-1).matchExpressions[0], { key: 'node.kubernetes.io/instance-type', operator: 'In', values: ['gaudi3-8x', 'trn2.48xlarge'] });
  assert.deepEqual(vals.nodeAgent.tolerations.map(t => t.key), ['nvidia.com/gpu', 'amd.com/gpu', 'habana.ai/gaudi', 'aws.amazon.com/neuron']);
  const again = run(mem(), { values: P.merge(chart, vals) });
  for (const x of again.vendors) assert.equal(x.nodeAgent.missed.length, 0, x.vendor);
  assert.equal(again.nodeAgentValues, null);
  // with the node agent off, nothing about it is said
  const off = run(mem(), { nodeAgent: false });
  assert.equal(off.nodeAgentValues, null); assert.equal(byId(off, 'pod-security').status, 'ok'); assert.equal(off.vendors[0].nodeAgent, null);
});

test('the collector rules are the chart\'s: NVIDIA and AMD series kept, Gaudi and Neuron dropped', () => {
  const rules = P.collectorRules();
  assert.ok(rules.keep.test('DCGM_FI_DEV_GPU_UTIL') && rules.keep.test('gpu_gfx_activity'));
  assert.ok(!rules.keep.test('habanalabs_utilization') && !rules.keep.test('neuroncore_utilization_ratio'));
  assert.ok(rules.app.test('nvidia-dcgm-exporter;') && rules.app.test(';device-metrics-exporter') && !rules.app.test('metric-exporter;'));
  assert.ok(rules.port.test('9400') && rules.port.test('5000') && !rules.port.test('41611'));
  // the same Gaudi exporter without the scrape annotation is not scraped at all
  const ds = load('daemonsets.json').items.map(d => (d.metadata.name === 'metric-exporter-ds' ? { ...d, spec: { template: { ...d.spec.template, metadata: { labels: d.spec.template.metadata.labels } } } } : d));
  const r = run(mem({ lists: { daemonsets: ds } }));
  assert.match(r.vendors.find(x => x.vendor === 'gaudi').why, /does not scrape habana-system\/metric-exporter-ds/);
  // a cluster's own keep-list that took habanalabs_ would collect it: the answer follows the rules given
  const wide = { ...rules, keep: /^(?:DCGM_FI_.*|gpu_.*|habanalabs_.*)$/ };
  assert.equal(run(mem(), { rules: wide }).vendors.find(x => x.vendor === 'gaudi').collected, true);
});

test('scheduling: node selectors, affinity operators, tolerations and cordons', () => {
  const n = (labels, taints = [], unschedulable = false) => ({ metadata: { labels }, spec: { taints, unschedulable } });
  const aff = exprs => ({ nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: exprs }] } } });
  assert.equal(P.landsOn(n({ a: '1' }), { affinity: aff([{ key: 'a', operator: 'In', values: ['1'] }]) }), null);
  assert.match(P.landsOn(n({ a: '2' }), { affinity: aff([{ key: 'a', operator: 'In', values: ['1'] }]) }), /affinity/);
  assert.equal(P.landsOn(n({}), { affinity: aff([{ key: 'a', operator: 'DoesNotExist' }]) }), null);
  assert.equal(P.landsOn(n({ a: '5' }), { affinity: aff([{ key: 'a', operator: 'Gt', values: ['4'] }]) }), null);
  assert.match(P.landsOn(n({ a: '1' }), { nodeSelector: { a: '2' } }), /no label a=2/);
  const t = [{ key: 'gpu', value: 'x', effect: 'NoSchedule' }];
  assert.match(P.landsOn(n({}, t), {}), /taint gpu=x:NoSchedule/);
  assert.equal(P.landsOn(n({}, t), { tolerations: [{ key: 'gpu', operator: 'Exists' }] }), null);
  assert.equal(P.landsOn(n({}, t), { tolerations: [{ operator: 'Exists' }] }), null, 'an empty key with Exists tolerates every taint');
  assert.match(P.landsOn(n({}, t), { tolerations: [{ key: 'gpu', operator: 'Equal', value: 'y' }] }), /taint/);
  assert.equal(P.landsOn(n({}, [{ key: 'p', effect: 'PreferNoSchedule' }]), {}), null);
  assert.match(P.landsOn(n({}, [], true), {}), /cordoned/);
  assert.equal(P.qty('500m'), 0.5); assert.equal(P.qty('2Gi'), 2 ** 31); assert.equal(P.qty('64453364Ki'), 64453364 * 1024); assert.equal(P.qty('1G'), 1e9);
});

test('storage: no default class, a missing named class, EKS without Auto Mode, two defaults; none in site mode', () => {
  const sc = (name, def, provisioner = 'csi.example.com', annotations = {}) => ({ metadata: { name, annotations: { ...(def ? { 'storageclass.kubernetes.io/is-default-class': 'true' } : {}), ...annotations } }, provisioner });
  assert.equal(byId(run(mem({ lists: { storageclasses: [sc('slow', false)] } })), 'storage').status, 'fail');
  const named = run(mem(), { values: P.merge(P.chartValues(), { fleetops: { persistence: { storageClass: 'fast' } } }) });
  assert.match(byId(named, 'storage').title, /StorageClass fast .* does not exist/);
  const eks = run(mem(), { platform: 'eks' });
  assert.equal(byId(eks, 'storage').status, 'fail'); assert.match(byId(eks, 'storage').title, /no ebs\.csi\.eks\.amazonaws\.com/);
  const auto = run(mem({ lists: { csidrivers: [{ metadata: { name: 'ebs.csi.eks.amazonaws.com' } }] } }), { platform: 'eks' });
  assert.equal(byId(auto, 'storage').status, 'ok');
  const taken = run(mem({ lists: { csidrivers: [{ metadata: { name: 'ebs.csi.eks.amazonaws.com' } }], storageclasses: [sc('aiinfratools-gp3', false, 'ebs.csi.eks.amazonaws.com', { 'meta.helm.sh/release-namespace': 'other' })] } }), { platform: 'eks' });
  assert.ok(taken.checks.some(c => c.id === 'release' && c.status === 'fail' && /belongs to the install in other/.test(c.title)));
  assert.equal(byId(run(mem({ lists: { storageclasses: [sc('a', true), sc('b', true)] } })), 'storage').status, 'warn');
  const site = run(mem(), { hub: 'https://hub.example.com' });
  assert.equal(site.mode, 'site'); assert.equal(byId(site, 'storage'), undefined);
});

test('permissions, pod security of a new or privileged namespace, room, an earlier release, the API server', () => {
  const denied = run(mem({ canI: (verb, res) => !(verb === 'list' && res === 'nodes') }));
  assert.equal(byId(denied, 'permissions').status, 'fail'); assert.match(byId(denied, 'permissions').title, /list nodes \(cluster-wide\)/);
  assert.equal(byId(run(mem({ canI: () => null })), 'permissions').status, 'skip');
  const asked = [];
  run(mem({ namespace: () => null, canI: (verb, res) => { asked.push(`${verb} ${res}`); return true; } }));
  assert.ok(asked.includes('create namespaces'), 'a namespace that does not exist yet must be creatable');
  const fresh = run(mem({ namespace: () => null }));
  assert.equal(byId(fresh, 'pod-security').status, 'warn'); assert.match(byId(fresh, 'pod-security').title, /will be created/);
  const priv = run(mem({ namespace: () => ({ metadata: { name: 'ai', labels: { 'pod-security.kubernetes.io/enforce': 'privileged' } } }) }));
  assert.equal(byId(priv, 'pod-security').status, 'ok'); assert.equal(priv.ok, true);

  const tainted = load('nodes.json').items.map(n => ({ ...n, spec: { taints: [{ key: 'dedicated', effect: 'NoSchedule' }] } }));
  assert.equal(byId(run(mem({ lists: { nodes: tainted } })), 'capacity').status, 'warn');

  const role = (name, rel, ns) => ({ metadata: { name, annotations: { 'meta.helm.sh/release-name': rel, 'meta.helm.sh/release-namespace': ns } } });
  assert.match(byId(run(mem({ lists: { clusterroles: [role('ai-aiinfratools-fleetops', 'aiinfratools', 'ai')] } })), 'release').title, /upgrades it in place/);
  assert.equal(byId(run(mem({ lists: { clusterroles: [role('ai-aiinfratools-fleetops', 'stack', 'ai')] } })), 'release').status, 'fail');

  const down = run(mem({ version: () => ({ error: 'connection refused' }) }));
  assert.equal(down.ok, false); assert.deepEqual(down.checks.map(c => c.id), ['cluster']);
  assert.equal(byId(run(mem({ version: () => ({ major: '1', minor: '20', gitVersion: 'v1.20.15' }) })), 'cluster').status, 'fail');
  const bare = run(mem({ lists: { nodes: load('nodes.json').items.filter(n => n.metadata.name.startsWith('cpu')) } }));
  assert.equal(byId(bare, 'accelerators').status, 'warn');
});

test('against a cluster it only reads: kubectl version, get and auth can-i, never a Secret', () => {
  const calls = [];
  const fake = (cmd, args) => {
    calls.push(args.join(' '));
    const i = args.indexOf('get'), what = i >= 0 ? args[i + 1] : null;
    if (args.includes('version')) return { code: 0, out: fs.readFileSync(path.join(MIXED, 'version.json'), 'utf8'), err: '' };
    if (args.includes('can-i')) return { code: 0, out: 'yes\n', err: '' };
    if (what === 'namespace') return { code: 0, out: fs.readFileSync(path.join(MIXED, 'namespace.json'), 'utf8'), err: '' };
    if (what) return { code: 0, out: fs.readFileSync(path.join(MIXED, `${what}.json`), 'utf8'), err: '' };
    return { code: 1, out: '', err: 'unexpected' };
  };
  const out = [];
  assert.equal(P.main(['--namespace', 'ai', '--context', 'prod'], { run: fake, log: s => out.push(s) }), 1);
  assert.ok(calls.length > 10);
  for (const c of calls) {
    assert.match(c, /^--context prod --request-timeout=15s (version|get|auth can-i) /, c);
    assert.ok(!/secret/.test(c.replace(/can-i create secrets/, '')), `reads no Secret: ${c}`);
  }
  assert.match(out.join(''), /Not ready: 1 would fail/);
});

test('the CLI, the MCP registration and the arguments', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/aiinfra.mjs'), 'preflight', '--from', MIXED, '--namespace', 'ai', '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stderr);
  const j = JSON.parse(r.stdout); assert.equal(j.namespace, 'ai'); assert.match(j.source, /files in/);
  const text = spawnSync(process.execPath, [path.join(ROOT, 'bin/aiinfra.mjs'), 'preflight', '--from', MIXED, '--namespace', 'ai'], { encoding: 'utf8' }).stdout;
  for (const s of ['FAIL  Namespace ai enforces', 'Intel Gaudi: 2 nodes', 'nodeAgent:', 'Not ready']) assert.ok(text.includes(s), s);
  assert.equal(TOOLS.preflight.file, 'bin/preflight.mjs'); assert.equal(CATALOG.preflight, 'run_command');
  assert.throws(() => P.parseArgs(['--platform', 'openshift']), /--platform/);
  assert.throws(() => P.parseArgs(['--namespace', 'Bad']), /--namespace/);
  assert.throws(() => P.parseArgs(['--bogus']), /unknown option/);
  assert.equal(P.main(['--from', path.join(os.tmpdir(), 'no-such-dir-preflight')], { log() {}, err() {} }), 2);
});
