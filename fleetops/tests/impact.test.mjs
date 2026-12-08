// fleetops impact: one identity across the sources. A store with three nodes, where each source names GPUs its own way:
// inventory (nvidia-smi -q style, with UUIDs, PCI addresses and a MIG device), placements with devices by UUID (DRA
// style), a pod known only from DCGM's pod label, a training job known only by node (Kubernetes pod limits), serving
// records for two pools, and evidence as a kernel log by PCI address, an NVSentinel event by UUID, a gpu-health state
// change and a device fault code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openStore } from '../src/store.mjs';
import { impact, identityIndex } from '../src/impact.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const T = Date.parse('2026-12-08T18:00:00Z') / 1000, H = 3600;
const U = (n, i) => `GPU-${n}${i}00c1d2e-0000-4000-8000-0000000000${n}${i}`.replace(/[^0-9A-Za-z-]/g, '0');
const gpus = n => Array.from({ length: 8 }, (_, i) => Object.assign({ gpu: String(i), uuid: U(n, i), pci: `0000:${(0x18 + i * 0x10).toString(16)}:00.0` },
  n === 'b' && i === 3 ? { mig: [{ uuid: 'MIG-b3aa0000-0000-4000-8000-000000000001', profile: '3g.40gb' }] } : {}));

async function seed() {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fo-impact-')), 's'), s = await openStore(dir);
  s.append('inventory', ['a', 'b', 'c'].map(n => ({ t: T - 10 * H, node: `node-${n}`, vendor: 'nvidia', kind: 'gpu', sku: 'H100', devices: 8, gpus: gpus(n), source: 'nvidia-smi' })));
  const dev = (n, i) => ({ node: `node-${n}`, uuid: U(n, i), device: `gpu-${i}` });
  s.append('placement', [
    { t: T - 5 * H, job: 'chat', pod: 'chat-0', namespace: 'serving', class: 'inference', start: T - 5 * H, devices: [0, 1, 2, 3].map(i => dev('a', i)), source: 'dra' },
    { t: T - 5 * H, job: 'chat', pod: 'chat-1', namespace: 'serving', class: 'inference', start: T - 5 * H, devices: [4, 5, 6, 7].map(i => dev('b', i)), source: 'dra' },
    { t: T - 5 * H, job: 'llm-train', pod: 'llm-train-0', namespace: 'research', class: 'training', node: 'node-c', gpuCount: 8, start: T - 5 * H, source: 'kubernetes' },
    { t: T - 9 * H, job: 'old-job', pod: 'old-0', namespace: 'x', node: 'node-a', gpuCount: 1, start: T - 9 * H, end: T - 8 * H, source: 'kubernetes' },
    { t: T - 5 * H, job: 'mig-user', pod: 'mig-0', namespace: 'serving', class: 'inference', start: T - 5 * H, devices: [{ node: 'node-b', uuid: 'MIG-b3aa0000-0000-4000-8000-000000000001', partition: true }], source: 'dra' },
  ]);
  // embed's pod is only known from DCGM's pod label on node-a GPU 5
  s.append('device', [{ t: T - 600, node: 'node-a', gpu: '5', vendor: 'nvidia', kind: 'gpu', sku: 'H100', job: 'embed-0', tensor: 0.3, faults: [], source: 'exporter:nvidia' },
    { t: T - 600, node: 'node-a', gpu: '7', vendor: 'nvidia', kind: 'gpu', sku: 'H100', tensor: 0, faults: ['xid48'], source: 'exporter:nvidia' }]);
  s.append('serving', [{ t: T - 300, pool: 'chat', windowS: 300, rate: 10, source: 'vllm-metrics' }, { t: T - 300, pool: 'embed-0', windowS: 300, rate: 50, source: 'vllm-metrics' }]);
  s.append('log', [
    { t: T - H, node: 'node-a', pci: '0000:68:00.0', code: 'xid79', class: 'bus', severity: 'hard', msg: 'NVRM: Xid (PCI:0000:68:00): 79, GPU has fallen off the bus', source: 'kernel' },
    { t: T - 2 * H, node: 'node-a', gpuUuid: U('a', 2), code: 'xid94', class: 'ecc', severity: 'hard', msg: 'contained ECC error', source: 'nvsentinel' },
    { t: T - 3 * H, node: 'node-c', code: 'k8s_KernelReady', class: 'node', severity: 'hard', msg: 'kernel deadlock', source: 'kubernetes' },
    { t: T - 3 * H, node: 'node-b', gpu: '6', code: 'info', class: 'info', severity: 'info', msg: 'boot', source: 'kernel' },
    { t: T - 40 * H, node: 'node-b', gpu: '6', code: 'xid79', class: 'bus', severity: 'hard', msg: 'old', source: 'kernel' },
  ]);
  s.append('health', [{ t: T - H, key: 'node-b/7', node: 'node-b', gpu: '7', from: 'serving', to: 'suspect', why: 'sbe rate' }]);
  return { s, dir };
}

test('identity: UUID → node/index (a MIG UUID → its GPU), PCI → index, node → its GPUs', async () => {
  const { s } = await seed(), idx = identityIndex(s, { at: T });
  assert.deepEqual(idx.byUuid.get(U('a', 2)), { node: 'node-a', gpu: '2', uuid: U('a', 2) });
  assert.deepEqual([idx.byUuid.get('MIG-b3aa0000-0000-4000-8000-000000000001').gpu, idx.byUuid.get('MIG-b3aa0000-0000-4000-8000-000000000001').profile], ['3', '3g.40gb']);
  assert.equal(idx.byPci.get('node-a|0000:68:00.0'), '5');
  assert.equal(idx.gpusOf.get('node-c').length, 8);
});

test('a GPU by UUID with an NVSentinel fault: chat loses one of two replicas → drain through gpu-health', async () => {
  const { s } = await seed(), r = impact(s, U('a', 2), { at: T });
  assert.deepEqual([r.kind, r.resolved, r.nodes, r.gpus], ['gpu', true, ['node-a'], [{ key: 'node-a/2', uuid: U('a', 2) }]]);
  assert.deepEqual(r.workloads, [{ job: 'chat', pod: 'chat-0', namespace: 'serving', class: 'inference', pool: 'chat', node: 'node-a', gpus: ['node-a/2'] }]);
  assert.deepEqual(r.pools, [{ pool: 'chat', replicas: 2, affected: 1, remaining: 1 }]);
  assert.deepEqual(r.evidence.map(e => [e.what, e.code, e.severity, e.gpu]), [['log', 'xid94', 'hard', '2']]);
  assert.equal(r.action.verdict, 'drain');
  assert.match(r.action.do, /cordon and drain node-a\/2 through gpu-health's approvals .*: chat keeps 1 of 2 replica\(s\)/);
});

test('a kernel log by PCI address on a single-replica pool known only from DCGM\'s pod label → shift first', async () => {
  const { s } = await seed(), r = impact(s, 'node-a/5', { at: T });
  assert.deepEqual(r.workloads.map(w => [w.pod, w.pool, w.gpus]), [['embed-0', 'embed-0', ['node-a/5']]]);
  assert.deepEqual(r.pools, [{ pool: 'embed-0', replicas: 1, affected: 1, remaining: 0 }]);
  assert.equal(r.evidence[0].code, 'xid79');
  assert.equal(r.action.verdict, 'shift-first');
  assert.match(r.action.do, /embed-0 has no replica outside node-a\/5: shift its traffic first \(plan it with `aiinfra inference shift`\)/);
});

test('a node: every GPU on it, node-level pods flagged, training gets checkpoint-and-requeue', async () => {
  const { s } = await seed(), r = impact(s, 'node-c', { at: T });
  assert.deepEqual([r.kind, r.gpus.length], ['node', 8]);
  assert.deepEqual(r.workloads, [{ job: 'llm-train', pod: 'llm-train-0', namespace: 'research', class: 'training', node: 'node-c', gpus: [], deviceUnknown: true }]);
  assert.deepEqual(r.evidence.map(e => e.code), ['k8s_KernelReady']);
  assert.equal(r.action.verdict, 'checkpoint-requeue');
  assert.match(r.action.do, /checkpoint and requeue llm-train off node-c/);
});

test('soft only → watch; nothing in the window → nothing to do; an idle GPU with a fault → quarantine; ended placements ignored', async () => {
  const { s } = await seed();
  const w = impact(s, 'node-b/7', { at: T });
  assert.deepEqual([w.action.verdict, w.evidence.map(e => e.code)], ['watch', ['serving→suspect']]);
  const n = impact(s, 'node-b/6', { at: T });
  assert.equal(n.action.verdict, 'no-evidence', 'info logs and a fault older than the window do not count');
  assert.match(n.action.do, /nothing to do: 1 workload\(s\) run on node-b\/6 and nothing points at it/);
  const q = impact(s, 'node-a/7', { at: T });
  assert.deepEqual([q.workloads.length, q.evidence.map(e => e.code), q.action.verdict], [0, ['xid48'], 'quarantine']);
  assert.ok(!impact(s, 'node-a', { at: T }).workloads.some(x => x.job === 'old-job'));
  assert.match(impact(s, 'node-b/1', { at: T }).action.do, /nothing runs on node-b\/1/);
  // a longer window reaches the old fault: chat-1 is on it and chat-0 is not
  const old = impact(s, 'node-b/6', { at: T, lookbackS: 48 * H });
  assert.deepEqual([old.action.verdict, old.pools], ['drain', [{ pool: 'chat', replicas: 2, affected: 1, remaining: 1 }]]);
});

test('a MIG UUID resolves to its GPU and the pods on either; pod:, job: and pool: targets; unknown targets', async () => {
  const { s } = await seed();
  const m = impact(s, 'MIG-b3aa0000-0000-4000-8000-000000000001', { at: T });
  assert.deepEqual([m.kind, m.gpus.map(g => g.key), m.workloads.map(w => w.pod)], ['mig', ['node-b/3'], ['mig-0']]);
  const pool = impact(s, 'pool:chat', { at: T });
  assert.deepEqual([pool.kind, pool.nodes, pool.gpus.length, pool.pools[0].affected], ['pool', ['node-a', 'node-b'], 8, 2]);
  assert.equal(pool.action.verdict, 'shift-first', 'both replicas have evidence against their devices (chat-0 xid94 on node-a/2)');
  assert.equal(impact(s, 'chat', { at: T }).kind, 'pool', 'a bare name that is a pool');
  assert.equal(impact(s, 'pod:llm-train-0', { at: T }).workloads[0].job, 'llm-train');
  assert.equal(impact(s, 'llm-train', { at: T }).kind, 'job');
  const u = impact(s, 'GPU-ffffffff-0000-4000-8000-000000000000', { at: T });
  assert.deepEqual([u.resolved, u.action.verdict], [false, 'unresolved']);
  assert.equal(impact(s, 'nowhere', { at: T }).action.verdict, 'unresolved');
});

test('pools with flow-control records show the priority bands and tenants behind them', () => {
  // a store with flow records (llm-d flow control): only query and summary are needed
  const recs = {
    inventory: [{ t: T - H, node: 'n1', devices: 2, gpus: [{ gpu: '0', uuid: 'GPU-11111111-0000' }, { gpu: '1' }] }],
    placement: [{ t: T - H, job: 'chat', pod: 'chat-0', start: T - H, devices: [{ node: 'n1', gpu: '0' }] }],
    flow: [{ t: T - 60, pool: 'chat', priority: 0, arrivals: 3000, shed: 200, tenants: { acme: {}, beta: {} } }, { t: T - 60, pool: 'chat', priority: 100, arrivals: 900, shed: 0 }],
    log: [{ t: T - 60, node: 'n1', gpu: '0', code: 'xid79', class: 'bus', severity: 'hard' }],
  };
  const store = { query: (k, { from = -Infinity, to = Infinity, where } = {}) => (recs[k] || []).filter(r => r.t > from && r.t <= to && (!where || where(r))), summary: () => ({ log: { to: T } }) };
  const r = impact(store, 'n1/0');
  assert.equal(r.at, T, 'the newest record in the store');
  assert.deepEqual(r.pools, [{ pool: 'chat', replicas: 1, affected: 1, remaining: 0, bands: [{ priority: 100, arrivals: 900, shed: 0, tenants: undefined }, { priority: 0, arrivals: 3000, shed: 200, tenants: ['acme', 'beta'] }] }]);
  assert.match(r.action.do, /Exposed: chat: priorities 100, 0 \(tenants acme, beta\)\./);
});

test('CLI: fleetops impact as text and JSON', async () => {
  const { dir } = await seed();
  const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
  const t = run(['impact', U('a', 2), '--store', dir, '--at', '2026-12-08T18:00:00Z']);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /^GPU-a200c1d2e.* at 2026-12-08T18:00:00Z: gpu; 1 GPU\(s\) on node-a/);
  assert.match(t.stdout, /serving\/chat-0 {2}job chat {2}pool chat {2}inference {2}node-a\/2/);
  assert.match(t.stdout, /Pool chat: 1 of 2 replica\(s\) affected, 1 left/);
  assert.match(t.stdout, /^DRAIN: cordon and drain node-a\/2/m);
  const j = JSON.parse(run(['impact', 'node-c', '--store', dir, '--json', '--lookback', '2h']).stdout).impact;
  assert.equal(j.action.verdict, 'no-evidence', 'the kernel deadlock was 3 h before the newest record');
  assert.notEqual(run(['impact', '--store', dir]).status, 0);
});
