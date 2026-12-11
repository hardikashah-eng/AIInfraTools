// fleetops nvsentinel-coverage: which GPU nodes NVSentinel's GPU health monitor watches. The example nodes and pods
// (examples/nvsentinel) are synthetic, written from the labels, images and release notes NVSentinel and the GPU
// Operator document; the cases below change one thing at a time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { objects, coverage, dcgmOfImage, nvlinked, LABELS, DCGM3_REMOVAL, MONITOR } from '../src/nvsentinel-coverage.mjs';
import { normalize } from '../src/query/findings.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const EX = path.join(here, '..', 'examples', 'nvsentinel');
const NODES = path.join(EX, 'nodes.json'), PODS = path.join(EX, 'pods.json');
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nvs-coverage-'));
const AT = Date.parse('2026-12-11T00:00:00Z') / 1000;
const example = () => ({ ...objects(fs.readFileSync(NODES, 'utf8')), pods: objects(fs.readFileSync(PODS, 'utf8')).pods });
const node = (name, labels = {}, { gpus = 8, product = 'NVIDIA-H100-80GB-HBM3', unschedulable = false } = {}) => ({ kind: 'Node', metadata: { name, labels: { 'nvidia.com/gpu.present': 'true', [LABELS.product]: product, ...labels } },
  spec: unschedulable ? { unschedulable: true } : {}, status: { capacity: { 'nvidia.com/gpu': String(gpus) } } });
const pod = (name, nodeName, { image = 'ghcr.io/nvidia/nvsentinel/gpu-health-monitor:v1.31.0', container = 'gpu-health-monitor', phase = 'Running', ready = true, ns = 'nvsentinel' } = {}) => ({ kind: 'Pod', metadata: { namespace: ns, name },
  spec: { nodeName, containers: [{ name: container, image }] }, status: { phase, conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }], containerStatuses: [{ restartCount: 0 }] } });
const ids = r => r.findings.map(f => `${f.id}:${f.node}`).sort();

test('the example: three blind nodes, 16 of 36 GPUs; at risk, partial and watched', () => {
  const r = coverage(example(), { at: AT });
  assert.deepEqual(r.totals, { gpuNodes: 6, gpus: 36, blind: 3, atRisk: 1, partial: 1, watched: 1, unverified: 0, blindGpus: 16, blindShare: 0.444 });
  assert.deepEqual(r.nodes.map(n => [n.node, n.status]), [['gpu-a02', 'blind'], ['gpu-b01', 'blind'], ['gpu-b02', 'blind'], ['gpu-a03', 'at-risk'], ['gpu-a01', 'partial'], ['gpu-b03', 'watched']]);
  assert.deepEqual(ids(r), ['dcgm3:gpu-a03', 'monitor-missing:gpu-b02', 'monitor-not-ready:gpu-b01', 'monitor-paused:gpu-a02', 'no-dcgm-label:gpu-b03', 'nvlink-ber-unwatched:gpu-a01', 'operand-paused:gpu-b02']);
  assert.deepEqual(r.findings.map(f => f.severity), ['critical', 'high', 'high', 'high', 'warning', 'warning', 'note']);
  assert.equal(r.checks.pods, 'checked'); assert.equal(r.checks.dcgmLabels, true); assert.equal(r.checks.dcgm3Removed, true);
  const paused = r.findings.find(f => f.id === 'monitor-paused');
  assert.match(paused.message, /a driver upgrade paused it/); assert.equal(paused.gpus, 8); assert.match(paused.action, /nvidia\.com\/gpu\.deploy\.client=true/);
  assert.equal(r.findings.filter(f => f.node === 'gpu-a02' && f.id === 'monitor-missing').length, 0, 'a paused node is not also missing its pod');
  assert.match(r.findings.find(f => f.id === 'monitor-not-ready').action, /kubectl logs -n nvsentinel nvsentinel-gpu-health-monitor-2bz9w/);
  assert.equal(r.nodes.find(n => n.node === 'gpu-a01').dcgm, '4.x');
  assert.ok(r.findings.every(f => typeof f.source === 'string' && f.source.startsWith('https://')));
});

test('the paused label: each value says why; absent or true is fine', () => {
  const one = v => coverage({ nodes: [node('n', { [LABELS.client]: v })] }, { at: AT });
  assert.match(one('paused-for-mig-change').findings[0].message, /a MIG change paused it/);
  assert.match(one('false').findings[0].message, /janitor does this during a GPU reset/);
  assert.match(one('weird').findings[0].message, /it is "weird"/);
  assert.equal(one('true').findings.length, 0);
  assert.equal(coverage({ nodes: [node('n')] }, { at: AT }).findings.length, 0);
  assert.equal(one('true').nodes[0].status, 'unverified', 'no pods given: not verified');
});

test('monitor pods: missing, not ready, pending; a different name with --monitor; none found at all', () => {
  const nodes = [node('a'), node('b'), node('c'), node('d')];
  const pods = [pod('nvs-gpu-health-monitor-1', 'a'), pod('nvs-gpu-health-monitor-2', 'c', { phase: 'Pending', ready: false }), pod('x', 'd', { container: 'gpu-health-monitor' })];
  const r = coverage({ nodes, pods }, { at: AT });
  assert.deepEqual(ids(r), ['monitor-missing:b', 'monitor-not-ready:c']);
  assert.match(r.findings.find(f => f.id === 'monitor-not-ready').message, /is Pending and not Ready/);
  assert.equal(r.nodes.find(n => n.node === 'd').status, 'watched', 'matched by container name');
  const other = coverage({ nodes: [node('a')], pods: [pod('health-agent-1', 'a', { container: 'agent' })] }, { at: AT, monitor: /health-agent/ });
  assert.equal(other.nodes[0].status, 'watched');
  const none = coverage({ nodes: [node('a')], pods: [pod('something', 'a', { container: 'other' })] }, { at: AT });
  assert.deepEqual(ids(none), ['no-monitor-pods:null']); assert.equal(none.checks.pods, 'no-monitor-pods'); assert.equal(none.nodes[0].status, 'unverified');
  assert.equal(MONITOR.test('nvsentinel-gpu-health-monitor-abc'), true);
});

test('DCGM 3.x: from the label or the image; high after the removal date, a warning before', () => {
  assert.equal(DCGM3_REMOVAL, '2026-11-30');
  const before = Date.parse('2026-11-01T00:00:00Z') / 1000;
  const lab = coverage({ nodes: [node('n', { [LABELS.dcgmVersion]: '3.x' })] }, { at: before });
  assert.equal(lab.findings[0].severity, 'warning'); assert.doesNotMatch(lab.findings[0].message, /has passed/); assert.equal(lab.nodes[0].status, 'at-risk');
  const img = coverage({ nodes: [node('n', {}, { product: 'NVIDIA-L40S' })], pods: [pod('nvidia-dcgm-x', 'n', { image: 'nvcr.io/nvidia/cloud-native/dcgm:3.3.9-1-ubuntu22.04', container: 'nvidia-dcgm', ns: 'gpu-operator' })] }, { at: AT });
  const f = img.findings.find(x => x.id === 'dcgm3');
  assert.equal(f.severity, 'high'); assert.match(f.message, /image DCGM 3\.3\.9/); assert.equal(f.dcgm, '3.3.9');
  assert.equal(coverage({ nodes: [node('n', { [LABELS.dcgmVersion]: '4.x' })], pods: [pod('e', 'n', { image: 'nvcr.io/nvidia/k8s/dcgm-exporter:3.3.9-3.6.1-ubuntu22.04', container: 'exporter' })] }, { at: AT }).findings.some(x => x.id === 'dcgm3'), false, 'the label wins over an image');
});

test('NVLink BER: NVLink products on DCGM 4.7 or later; not PCIe, not older DCGM', () => {
  const at47 = (product, tag = '4.7.0-4.8.1-ubuntu22.04') => coverage({ nodes: [node('n', {}, { product })], pods: [pod('nvidia-dcgm-exporter-1', 'n', { image: `nvcr.io/nvidia/k8s/dcgm-exporter:${tag}`, container: 'nvidia-dcgm-exporter', ns: 'gpu-operator' })] }, { at: AT });
  assert.equal(at47('NVIDIA-H100-80GB-HBM3').findings.find(f => f.id === 'nvlink-ber-unwatched').dcgm, '4.7.0');
  assert.equal(at47('NVIDIA-GB200').findings.some(f => f.id === 'nvlink-ber-unwatched'), true);
  assert.equal(at47('NVIDIA-H100-PCIe').findings.some(f => f.id === 'nvlink-ber-unwatched'), false);
  assert.equal(at47('NVIDIA-H100-80GB-HBM3', '4.6.2-4.7.1-ubuntu22.04').findings.some(f => f.id === 'nvlink-ber-unwatched'), false);
  for (const p of ['NVIDIA-A100-SXM4-80GB', 'NVIDIA-H200', 'NVIDIA-H200-NVL', 'NVIDIA-B200', 'NVIDIA-B300', 'NVIDIA-GH200-480GB', 'NVIDIA-H800']) assert.equal(nvlinked(p), true, p);
  for (const p of ['NVIDIA-L40S', 'NVIDIA-A100-PCIE-40GB', 'NVIDIA-RTX-PRO-6000', null]) assert.equal(nvlinked(p), false, String(p));
  assert.equal(dcgmOfImage('nvcr.io/nvidia/k8s/dcgm-exporter:4.7.0-4.8.1-ubuntu22.04'), '4.7.0');
  assert.equal(dcgmOfImage('registry:5000/nvidia/cloud-native/dcgm:4.8.1-1-ubuntu24.04@sha256:ab'), '4.8.1');
  for (const i of ['nvcr.io/nvidia/k8s/dcgm-exporter', 'nvcr.io/nvidia/k8s/dcgm-exporter:latest', 'ghcr.io/x/dcgm-tools:4.7.0', 7]) assert.equal(dcgmOfImage(i), null, String(i));
});

test('the GPU Operator gates, the DCGM label, non-GPU nodes and cordons', () => {
  const r = coverage({ nodes: [node('a', { [LABELS.dcgm]: 'paused-for-driver-upgrade', [LABELS.exporter]: 'true', [LABELS.dcgmVersion]: '4.x' }), node('b'),
    { kind: 'Node', metadata: { name: 'cpu', labels: {} }, status: { capacity: { cpu: '64' } } },
    { kind: 'Node', metadata: { name: 'gfd-only', labels: { [LABELS.count]: '2' } }, status: {} }, node('c', {}, { unschedulable: true })] }, { at: AT });
  assert.deepEqual(r.nodes.map(n => n.node).sort(), ['a', 'b', 'c', 'gfd-only'], 'a CPU node is not a GPU node; the GFD count label is enough');
  const op = r.findings.find(f => f.id === 'operand-paused');
  assert.equal(op.node, 'a'); assert.match(op.message, /DCGM host engine/);
  assert.deepEqual(r.findings.filter(f => f.id === 'no-dcgm-label').map(f => f.node).sort(), ['b', 'c', 'gfd-only']);
  assert.equal(r.nodes.find(n => n.node === 'c').cordoned, true);
  assert.equal(r.nodes.find(n => n.node === 'gfd-only').gpus, 2);
  assert.equal(coverage({ nodes: [node('x')] }, { at: AT }).findings.length, 0, 'no node is labelled, so a missing label says nothing');
  const empty = coverage({ nodes: [] }, { at: AT });
  assert.deepEqual(empty.totals, { gpuNodes: 0, gpus: 0, blind: 0, atRisk: 0, partial: 0, watched: 0, unverified: 0, blindGpus: 0, blindShare: null });
});

test('inputs: Lists, arrays, single objects, JSON lines; errors name the line', () => {
  assert.equal(objects(JSON.stringify([node('a'), pod('p', 'a')])).pods.length, 1);
  assert.equal(objects(node('a')).nodes.length, 1);
  assert.equal(objects(`${JSON.stringify(node('a'))}\n\n${JSON.stringify(node('b'))}\n`).nodes.length, 2);
  assert.deepEqual(objects('  '), { nodes: [], pods: [] });
  assert.throws(() => objects(`${JSON.stringify(node('a'))}\nnot json`), /line 2: not JSON/);
});

test('findings import into the fleet store\'s findings', () => {
  const out = JSON.parse(run(['nvsentinel-coverage', NODES, PODS, '--at', '2026-12-11', '--json']).stdout);
  const n = normalize(out, { t: AT });
  assert.equal(n.command, 'fleetops nvsentinel-coverage'); assert.equal(n.findings.length, 7); assert.equal(n.skipped, 0);
  assert.deepEqual(n.findings[0].entity, { type: 'node', id: 'gpu-a02' }); assert.equal(n.findings[0].severity, 'critical');
});

test('CLI: text, --json, --monitor, usage errors', () => {
  const t = run(['nvsentinel-coverage', NODES, PODS, '--at', '2026-12-11']);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /6 GPU node\(s\), 36 GPU\(s\) at 2026-12-11T00:00:00Z: blind 3 \(16 GPU\(s\), 44%\)/);
  assert.match(t.stdout, /monitor pods: checked/); assert.match(t.stdout, /CRITICAL monitor-paused gpu-a02/);
  const nodesOnly = run(['nvsentinel-coverage', NODES, '--at', '2026-12-11']);
  assert.match(nodesOnly.stdout, /monitor pods: not checked/);
  const j = JSON.parse(run(['nvsentinel-coverage', NODES, PODS, '--json', '--monitor', 'no-such-pod']).stdout).nvsentinelCoverage;
  assert.equal(j.checks.pods, 'no-monitor-pods');
  const none = run(['nvsentinel-coverage', PODS]); assert.equal(none.status, 1); assert.match(none.stderr, /no Node in/);
  assert.equal(run(['nvsentinel-coverage']).status, 1);
  assert.match(run(['nvsentinel-coverage', NODES, '--monitor']).stderr, /--monitor takes a regular expression/);
  assert.match(run(['nvsentinel-coverage', NODES, '--monitor', '(']).stderr, /--monitor:/);
  const bad = path.join(dir, 'bad.json'); fs.writeFileSync(bad, '{"kind":"Node"}\n{oops');
  assert.match(run(['nvsentinel-coverage', bad]).stderr, /bad\.json: line 2: not JSON/);
  const clean = run(['nvsentinel-coverage', path.join(dir, 'x.json')]); assert.equal(clean.status, 1);
  const quiet = path.join(dir, 'quiet.json'); fs.writeFileSync(quiet, JSON.stringify(node('ok', { [LABELS.client]: 'true' })));
  assert.match(run(['nvsentinel-coverage', quiet]).stdout, /no findings/);
});
