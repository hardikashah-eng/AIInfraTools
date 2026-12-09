// fleetops logs: one failure seen by six sources that name the GPU six ways (PCI address, UUID, node/index, rank,
// pod, port), merged into one view where every line carries the same node, GPU, UUID and the pod that held it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MemStore } from '../src/memstore.mjs';
import { openStore } from '../src/store.mjs';
import { logView, storyOf, matcher } from '../src/logview.mjs';
import { logsPage } from '../src/logview-page.mjs';
import { identityIndex } from '../src/impact.mjs';
import { sniff } from '../src/bundle.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs'), SIG = path.join(here, 'fixtures', 'signals');
const T = Date.parse('2026-12-09T03:00:00Z') / 1000, M = 60;
const run = (a, opts = {}) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' }, ...opts });
const U = g => `GPU-a17${g}0000-1111-4000-8000-00000000000${g}`;

function seed(s = new MemStore()) {
  s.append('inventory', [{ t: T - 3600, node: 'gpu-a17', sku: 'H100', devices: 8, gpus: Array.from({ length: 8 }, (_, g) => ({ gpu: String(g), uuid: U(g), pci: `0000:${(0x18 + g * 0x10).toString(16)}:00` })) }]);
  s.append('placement', [
    { t: T - 3600, job: 'llama-train', pod: 'train/llama-train-3', start: T - 3600, devices: [0, 1, 2, 3].map(g => ({ uuid: U(g) })), source: 'dra' },
    { t: T - 3600, job: 'chat', pod: 'serving/chat-1', start: T - 3600, end: T + 10 * M, devices: [4, 5, 6, 7].map(g => ({ uuid: U(g) })), source: 'dra' },
  ]);
  s.append('log', [
    { t: T, node: 'gpu-a17', pci: '0000:38:00', code: 'xid79', class: 'bus', severity: 'hard', msg: 'NVRM: Xid (PCI:0000:38:00): 79, GPU has fallen off the bus', source: 'kernel' },
    { t: T + 5, node: 'gpu-a17', gpuUuid: U(2), code: 'xid79', class: 'bus', severity: 'hard', msg: 'GPU has fallen off the bus', source: 'nvsentinel' },
    { t: T + 40, node: 'gpu-a17', rank: 2, code: 'cuda_error', class: 'app', severity: 'hard', msg: 'CUDA error: unspecified launch failure', source: 'app-log' },
    { t: T + 70, node: 'gpu-a17', pod: 'train/llama-train-3', code: 'back_off', class: 'app', severity: 'soft', msg: 'Back-off restarting failed container', source: 'kubernetes-events' },
    { t: T - 600, node: 'gpu-a17', code: 'nccl_version', class: 'info', severity: 'info', msg: 'NCCL version 2.21.5', source: 'app-log' },
    { t: T + 1, node: 'gpu-b02', pci: '0000:18:00', code: 'pcie_aer_corrected', class: 'pcie', severity: 'soft', source: 'kernel' },
  ]);
  s.append('device', [
    { t: T - 30, node: 'gpu-a17', gpu: '2', eccDbeTotal: 0, faults: [], job: 'llama-train-3' },
    { t: T + 10, node: 'gpu-a17', gpu: '2', eccDbeTotal: 1, faults: ['xid79'], remapPending: true, job: 'llama-train-3', source: 'exporter:nvidia' },
    { t: T + 20, node: 'gpu-a17', gpu: '2', eccDbeTotal: 1, faults: ['xid79'], remapPending: true },
  ]);
  s.append('health', [{ t: T + 60, node: 'gpu-a17', gpu: '2', key: 'gpu-a17/2', from: 'healthy', to: 'quarantined', why: 'xid79' }]);
  s.append('port', [{ t: T - 60, switch: 'gpu-a17', port: 'mlx5_2/1', nic: true, symbolErrors: 4, linkDowned: 0 }, { t: T + 30, switch: 'gpu-a17', port: 'mlx5_2/1', nic: true, symbolErrors: 4, linkDowned: 1 }]);
  s.append('check', [{ t: T + 90, node: 'gpu-a17', gpu: '2', check: 'dcgm-diag', ok: false, detail: 'PCIe link failure' }, { t: T + 90, node: 'gpu-a17', check: 'nccl-allreduce', ok: true, value: 400 }]);
  s.append('job', [{ t: T + 45, job: 'llama-train', status: 'failed', cause: 'device', nodes: ['gpu-a17'] }]);
  s.append('change', [{ t: T - 7200, kind: 'driver', target: 'gpu-a17', summary: '550.54 → 560.35' }]);
  return s;
}

test('every source resolved to node, GPU index and UUID, with the pod that held the GPU then', () => {
  const ev = logView(seed(), { from: T - 3 * 3600, to: T + 3600 });
  const gpu2 = ev.filter(e => e.node === 'gpu-a17' && e.gpu === '2');
  assert.deepEqual(gpu2.map(e => [e.source, e.code, e.resolvedBy ?? '-']), [
    ['kernel', 'xid79', 'pci'], ['nvsentinel', 'xid79', 'uuid'], ['exporter:nvidia', 'xid79', '-'], ['exporter:nvidia', 'ecc_dbe', '-'], ['exporter:nvidia', 'remap_pending', '-'],
    ['gpu-health', 'healthy→quarantined', '-'], ['admit-node', 'dcgm-diag failed', '-'],
  ].map(([s, c, r]) => [s === 'admit-node' ? 'check' : s, c, r]));
  for (const e of gpu2) { assert.equal(e.uuid, U(2)); assert.deepEqual(e.who.map(w => w.pod), ['train/llama-train-3']); }
  const app = ev.find(e => e.code === 'cuda_error');
  assert.deepEqual(app.who.map(w => w.pod), ['train/llama-train-3', 'serving/chat-1'], 'a node-level line lists who held GPUs on the node then');
  assert.equal(ev.find(e => e.kind === 'port').code, 'mlx5_2/1: linkDowned');
  assert.equal(ev.find(e => e.kind === 'port').severity, 'hard');
  assert.equal(ev.find(e => e.kind === 'job').node, 'gpu-a17');
  assert.equal(ev.find(e => e.kind === 'change').node, 'gpu-a17');
  assert.ok(!ev.some(e => e.code === 'nccl_version'), 'info lines hidden by default');
  assert.ok(logView(seed(), { from: T - 3 * 3600, to: T + 3600, severity: 'ignore' }).some(e => e.code === 'nccl_version'));
  assert.equal(ev.find(e => e.node === 'gpu-b02').gpu, undefined, 'no inventory for gpu-b02: the PCI address stays unresolved');
  assert.equal(logView(seed(), { from: T - 3 * 3600, to: T + 3600, severity: 'hard' }).filter(e => e.severity === 'soft').length, 0);
});

test('targets: a UUID, node/index, node, pod, job and pool select the same story', () => {
  const s = seed(), idx = identityIndex(s, { at: T + 3600 });
  const all = logView(s, { from: T - 3 * 3600, to: T + 3600 }), pick = t => all.filter(matcher(t, idx)).map(e => e.code);
  assert.deepEqual(pick(U(2)), pick('gpu-a17/2'));
  assert.ok(pick('gpu-a17/2').includes('cuda_error'), 'node-level lines are kept for a GPU of that node');
  assert.ok(!pick('gpu-a17/5').includes('remap_pending'), 'another GPU\'s events are not');
  assert.ok(pick('pod:llama-train-3').includes('xid79') && pick('pod:llama-train-3').includes('back_off'));
  assert.ok(pick('job:llama-train').includes('job failed'));
  assert.ok(!pick('pool:none').length);
  assert.ok(pick('gpu-b02').includes('pcie_aer_corrected'));
});

test('the story: the first hard event, the GPUs and the workloads it hit', () => {
  const st = storyOf(logView(seed(), { from: T - 3 * 3600, to: T + 3600 }));
  assert.equal(st.first.source, 'kernel');
  assert.equal(st.first.code, 'xid79');
  assert.deepEqual(st.gpus, ['gpu-a17/2']);
  assert.deepEqual(st.victims, ['train/llama-train-3', 'serving/chat-1']);
  assert.ok(st.sources.includes('nvsentinel') && st.sources.includes('gpu-health'));
  assert.equal(storyOf([]), null);
});

test('the HTML page embeds the events safely and needs no network', () => {
  const ev = logView(seed(), { from: T - 3 * 3600, to: T + 3600 });
  ev[0].msg = '</script><img src=x onerror=alert(1)>';
  const html = logsPage(ev, { target: 'gpu-a17/<b>', story: storyOf(ev) });
  assert.ok(!html.includes('</script><img'), 'embedded data cannot close the script tag');
  assert.match(html, /default-src 'none'/);
  assert.match(html, /<title>fleetops logs · gpu-a17\/b<\/title>/);
  assert.match(html, /textContent/);
});

test('NVSentinel events are recognized by content', () => {
  const text = fs.readFileSync(path.join(here, 'fixtures', 'nvsentinel-events.jsonl'), 'utf8');
  assert.equal(sniff('events.jsonl', text), 'nvsentinel');
});

test('CLI on a store: text, a target, --around, --json and --html', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-logs-')), store = path.join(dir, 's'), st = await openStore(store), m = seed();
  for (const k of Object.keys(m.data)) st.append(k, m.query(k, {}));
  const out = run(['logs', 'gpu-a17/2', '--store', store, '--around', '2026-12-09T03:00:00Z', '--window', '1h']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /First: 2026-12-09T03:00:00Z xid79 on gpu-a17 GPU 2 GPU-a1720000… \(held by train\/llama-train-3\)\./);
  assert.match(out.stdout, /hard {2}kernel .*xid79 .*\[train\/llama-train-3\] {2}\(GPU from PCI address\)/);
  assert.match(out.stdout, /hard {2}nvsentinel .*\(GPU from UUID\)/);
  assert.doesNotMatch(out.stdout, /pcie_aer_corrected/, 'another node');
  const j = JSON.parse(run(['logs', 'pod:llama-train-3', '--store', store, '--json']).stdout).logs;
  assert.equal(j.target, 'pod:llama-train-3');
  assert.ok(j.events.length >= 8);
  const html = path.join(dir, 'v.html');
  assert.match(run(['logs', '--store', store, '--html', html]).stdout, /wrote .*v\.html/);
  assert.match(fs.readFileSync(html, 'utf8'), /Unified log view/);
  assert.match(run(['logs', 'gpu-zz', '--store', store]).stdout, /nothing for gpu-zz/);
  assert.match(run(['logs', '--store', store, '--source', 'nvsentinel', '--json']).stdout, /"source": "nvsentinel"/);
});

test('CLI on raw files: recognized by content, hosts inferred from file names, PCI resolved through nvidia-smi -q', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-logs-files-'));
  fs.copyFileSync(path.join(SIG, 'nvidia_smi_q.txt'), path.join(dir, 'gpu-a01.nvidia-smi-q.txt'));
  for (const f of ['kernel.log', 'k8s_events.json']) fs.copyFileSync(path.join(SIG, f), path.join(dir, f));
  fs.copyFileSync(path.join(here, 'fixtures', 'nvsentinel-events.jsonl'), path.join(dir, 'nvsentinel.jsonl'));
  const files = fs.readdirSync(dir).map(f => path.join(dir, f));
  const out = run(['logs', '--files', ...files], { cwd: dir });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /kernel +gpu-a01 GPU 1 GPU-9f8e7d6c… +xid48/);
  assert.match(out.stdout, /nvsentinel/);
  assert.match(out.stdout, /kubernetes-events/);
  assert.ok(!fs.existsSync(path.join(dir, 'fleet-data')), 'nothing stored');
  const one = run(['logs', 'gpu-a01/1', '--files', ...files, '--json'], { cwd: dir });
  const ev = JSON.parse(one.stdout).logs.events;
  assert.ok(ev.length && ev.every(e => e.node === 'gpu-a01' && (e.gpu == null || e.gpu === '1')));
  assert.notEqual(run(['logs', '--files'], { cwd: dir }).status, 0);
});
