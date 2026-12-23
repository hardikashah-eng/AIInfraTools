// fleetops impact on a job written as one placement per node with no pod (`node` + `gpuCount`, the shape the schema
// allows and `data import custom` writes from a scheduler export with one row per job and node). Each of those records
// is the job on that node, not an older report of the same thing, so every node it runs on counts. The fleet is
// synthetic: two 8-GPU nodes (the H100 SXM count per HGX board) and one hard kernel log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../src/store.mjs';
import { impact } from '../src/impact.mjs';
import { identityIndex, activeWorkloads } from '../src/identity.mjs';

const T = Date.parse('2026-12-22T18:00:00Z') / 1000, H = 3600;

async function seed({ samples = false } = {}) {
  const s = await openStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fo-impact-nodes-')), 's'));
  s.append('inventory', ['a', 'b'].map(n => ({ t: T - 10 * H, node: `node-${n}`, vendor: 'nvidia', kind: 'gpu', sku: 'H100', devices: 8, source: 'nvidia-smi' })));
  // the job on node-a, then on node-b one second later: node-b's record is the newer one
  s.append('placement', [
    { t: T - 5 * H, job: 'pretrain', namespace: 'research', class: 'training', node: 'node-a', gpuCount: 8, start: T - 5 * H, source: 'custom' },
    { t: T - 5 * H + 1, job: 'pretrain', namespace: 'research', class: 'training', node: 'node-b', gpuCount: 8, start: T - 5 * H, source: 'custom' },
  ]);
  if (samples) {
    // DCGM's job label on one GPU of each node, and a fault code on node-a GPU 3
    s.append('device', [
      { t: T - 600, node: 'node-a', gpu: '3', vendor: 'nvidia', kind: 'gpu', sku: 'H100', job: 'pretrain', faults: ['xid79'], source: 'exporter:nvidia' },
      { t: T - 600, node: 'node-b', gpu: '0', vendor: 'nvidia', kind: 'gpu', sku: 'H100', job: 'pretrain', faults: [], source: 'exporter:nvidia' },
    ]);
  } else {
    s.append('log', [{ t: T - H, node: 'node-a', gpu: '3', code: 'xid79', class: 'bus', severity: 'hard', msg: 'GPU has fallen off the bus', source: 'kernel' }]);
  }
  return s;
}

test('a node that runs one of a job\'s per-node placements: the job is affected, not "nothing runs on node-a"', async () => {
  const r = impact(await seed(), 'node-a', { at: T });
  assert.deepEqual(r.workloads, [{ job: 'pretrain', namespace: 'research', class: 'training', node: 'node-a', gpus: [], deviceUnknown: true }]);
  assert.equal(r.action.verdict, 'checkpoint-requeue');
  assert.match(r.action.do, /^checkpoint and requeue pretrain off node-a/);
});

test('the job as the target covers every node it runs on', async () => {
  const r = impact(await seed(), 'job:pretrain', { at: T });
  assert.equal(r.kind, 'job');
  assert.deepEqual(r.nodes, ['node-a', 'node-b']);
  assert.deepEqual(r.workloads.map(w => w.node), ['node-a', 'node-b']);
});

test('a DCGM job label joins the placement on its own node, and the action names the job once', async () => {
  const s = await seed({ samples: true });
  const w = activeWorkloads(s, identityIndex(s, { at: T }), { at: T, lookbackS: 3600 });
  assert.deepEqual(w.map(x => [x.node, x.gpus, x.nodeLevel]), [['node-a', ['node-a/3'], false], ['node-b', ['node-b/0'], false]]);
  const r = impact(s, 'job:pretrain', { at: T });
  assert.equal(r.action.verdict, 'checkpoint-requeue');
  assert.match(r.action.do, /^checkpoint and requeue pretrain off /);
  assert.doesNotMatch(r.action.do, /pretrain, pretrain/);
});

test('reports of the same pod, or of the same podless job on the same node, still collapse to the latest', async () => {
  const s = await openStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fo-impact-nodes-')), 's'));
  s.append('inventory', [{ t: T - 10 * H, node: 'node-a', vendor: 'nvidia', kind: 'gpu', sku: 'H100', devices: 8, source: 'nvidia-smi' }]);
  s.append('placement', [
    { t: T - 3 * H, job: 'chat', pod: 'chat-0', namespace: 'serving', node: 'node-a', gpuCount: 2, start: T - 3 * H, source: 'kubernetes' },
    { t: T - 2 * H, job: 'chat', pod: 'chat-0', namespace: 'serving', node: 'node-a', gpuCount: 4, start: T - 3 * H, source: 'kubernetes' },
    { t: T - 3 * H, job: 'sweep', namespace: 'research', node: 'node-a', gpuCount: 1, start: T - 3 * H, source: 'custom' },
    { t: T - 2 * H, job: 'sweep', namespace: 'research', node: 'node-a', gpuCount: 2, start: T - 3 * H, source: 'custom' },
  ]);
  const w = activeWorkloads(s, identityIndex(s, { at: T }), { at: T, lookbackS: 3600 });
  assert.deepEqual(w.map(x => [x.job, x.gpuCount]).sort(), [['chat', 4], ['sweep', 2]]);
});
