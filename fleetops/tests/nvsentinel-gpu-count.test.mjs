// fleetops nvsentinel-coverage: a node's GPUs are counted when its device plugin advertises none. The nodes are
// synthetic, one per case. A node paused for a driver upgrade (the exact case the command looks for) has its device
// plugin paused too, and the kubelet keeps nvidia.com/gpu in its capacity at "0"; a node whose GPUs are all
// MIG-partitioned under the mixed strategy advertises nvidia.com/mig-* resources and no nvidia.com/gpu. Both still
// carry GPU Feature Discovery's nvidia.com/gpu.count, which is what the blind count needs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { coverage, LABELS } from '../src/nvsentinel-coverage.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const AT = Date.parse('2026-12-11T00:00:00Z') / 1000;
const node = (name, labels, capacity) => ({ kind: 'Node', metadata: { name, labels: { [LABELS.present]: 'true', [LABELS.product]: 'NVIDIA-H100-80GB-HBM3', ...labels } },
  spec: {}, status: { capacity: { cpu: '96', ...capacity } } });
const paused = node('gpu-paused', { [LABELS.count]: '8', [LABELS.client]: 'paused-for-driver-upgrade', 'nvidia.com/gpu.deploy.device-plugin': 'paused-for-driver-upgrade' }, { 'nvidia.com/gpu': '0' });
const serving = node('gpu-serving', { [LABELS.count]: '8' }, { 'nvidia.com/gpu': '8' });

test('a node paused for a driver upgrade counts its 8 GPUs as blind, not 0', () => {
  const r = coverage({ nodes: [paused, serving] }, { at: AT });
  assert.equal(r.nodes.find(n => n.node === 'gpu-paused').gpus, 8);
  assert.deepEqual([r.totals.gpus, r.totals.blind, r.totals.blindGpus, r.totals.blindShare], [16, 1, 8, 0.5]);
  const f = r.findings.find(x => x.id === 'monitor-paused');
  assert.equal(f.gpus, 8);
  assert.match(f.message, /Its 8 GPU\(s\) have no NVSentinel fault detection/);
});

test('a node whose GPUs are all MIG slices (mixed strategy) counts its GPUs from the label', () => {
  // with nvidia.com/gpu left in capacity at 0, or not there at all
  for (const gpu of [{ 'nvidia.com/gpu': '0' }, {}]) {
    const mig = node('gpu-mig', { [LABELS.count]: '8', [LABELS.client]: 'paused-for-mig-change' }, { ...gpu, 'nvidia.com/mig-1g.10gb': '56' });
    const r = coverage({ nodes: [mig] }, { at: AT });
    assert.deepEqual([r.nodes[0].gpus, r.totals.blindGpus, r.totals.blindShare], [8, 8, 1], JSON.stringify(gpu));
  }
});

test('a capacity the device plugin advertises still wins; with neither a capacity nor a label the count stays 0', () => {
  const r = coverage({ nodes: [node('gpu-cap', { [LABELS.count]: '8' }, { 'nvidia.com/gpu': '4' }), node('gpu-none', {}, { 'nvidia.com/gpu': '0' })] }, { at: AT });
  assert.deepEqual(r.nodes.map(n => [n.node, n.gpus]).sort(), [['gpu-cap', 4], ['gpu-none', 0]]);
  const bare = coverage({ nodes: [node('gpu-label-only', { [LABELS.count]: '2' }, {})] }, { at: AT });
  assert.equal(bare.nodes[0].gpus, 2);
});

test('the CLI says 8 GPUs are blind on the paused node', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nvs-gpu-count-')), file = path.join(dir, 'nodes.json');
  fs.writeFileSync(file, JSON.stringify({ kind: 'List', items: [paused, serving] }));
  const res = spawnSync(process.execPath, [CLI, 'nvsentinel-coverage', file, '--at', '2026-12-11'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /blind 1 \(8 GPU\(s\), 50%\)/);
  assert.match(res.stdout, /gpu-paused\s+blind\s+8 GPU/);
  const json = spawnSync(process.execPath, [CLI, 'nvsentinel-coverage', file, '--at', '2026-12-11', '--json'], { encoding: 'utf8' });
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).nvsentinelCoverage.totals.blindGpus, 8);
  fs.rmSync(dir, { recursive: true, force: true });
});
