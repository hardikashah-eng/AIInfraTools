// Kubernetes DRA (resource.k8s.io/v1) → the data layer: GPU UUIDs and PCI addresses per node, the devices each pod's
// claims hold, and the report (free devices, pending claims that can't fit, claims on a device that is gone).
// tests/fixtures/dra.json is a `kubectl get resourceslices,resourceclaims,deviceclasses,pods -A -o json` List in the
// shapes of Kubernetes v1 and the DRA driver for NVIDIA GPUs v25.12.0 (device names, attributes, classes' CEL).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as Dra from '../src/adapters/dra.mjs';
import { sniff } from '../src/bundle.mjs';
import { openStore } from '../src/store.mjs';
import { pciMap } from '../tools/cmd/data.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), FIX = path.join(here, 'fixtures', 'dra.json'), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const text = fs.readFileSync(FIX, 'utf8'), objs = () => Dra.draObjects(text);
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });

test('objects from a List, an array or JSON lines; quantities; a stale pool generation is ignored', () => {
  const o = objs();
  assert.deepEqual([o.slices.length, o.claims.length, o.classes.length, o.pods.length], [4, 5, 2, 3]);
  const lines = JSON.parse(text).items.map(x => JSON.stringify(x)).join('\n');
  assert.equal(Dra.draObjects(lines).claims.length, 5);
  assert.equal(Dra.draObjects(JSON.parse(text).items).slices.length, 4);
  assert.deepEqual(['80Gi', '81559Mi', '1.5Ti', '8000000000', '2k', 'x'].map(Dra.quantity), [80 * 2 ** 30, 81559 * 2 ** 20, 1.5 * 2 ** 40, 8e9, 2000, undefined]);
  const d = Dra.devicesOf(o);
  // node-c's generation-1 slice published 8 GPUs; generation 2 publishes 7 (gpu-7 is gone)
  assert.equal([...d.values()].filter(x => x.node === 'node-c').length, 7);
  const g = d.get('gpu.nvidia.com/node-a/gpu-3');
  assert.deepEqual([g.gpu, g.pci, g.sku, g.type, g.partition, g.memGB, g.driverVersion], ['3', '0000:48:00.0', 'NVIDIA H100 80GB HBM3', 'gpu', false, 79.6, '580.95.5']);
  const m = d.get('gpu.nvidia.com/node-b/gpu-0-mig-1g.10gb-19-1');
  assert.deepEqual([m.gpu, m.partition, m.profile, m.parentUUID], ['0', true, '1g.10gb', d.get('gpu.nvidia.com/node-b/gpu-0').uuid]);
});

test('inventory: per node, GPUs with UUID and PCI (the join to DCGM, NVSentinel and kernel logs), MIG under its GPU', () => {
  const inv = Dra.draInventory(objs(), { t: 100 });
  assert.deepEqual(inv.map(r => [r.node, r.devices, r.partitions, r.deviceMemGB, r.source]), [['node-a', 8, undefined, 79.6, 'dra'], ['node-b', 4, 2, 79.6, 'dra'], ['node-c', 7, undefined, 79.6, 'dra']]);
  const a = inv[0];
  assert.deepEqual([a.vendor, a.kind, a.sku, a.versions], ['nvidia', 'gpu', 'NVIDIA H100 80GB HBM3', { driver: '580.95.5', cuda: '13.0.0' }]);
  assert.deepEqual(a.gpus.map(g => g.gpu), ['0', '1', '2', '3', '4', '5', '6', '7']);
  assert.match(a.gpus[2].uuid, /^GPU-/);
  assert.equal(a.gpus[2].pci, '0000:38:00.0');
  assert.deepEqual(inv[1].gpus[0].mig.map(x => x.profile), ['1g.10gb', '1g.10gb']);
  assert.equal(inv[1].gpus[1].mig, undefined);
});

test('placements: the devices each pod holds, named as fleetops names jobs; MIG counted as partitions', () => {
  const p = Dra.draPlacements(objs(), { t: 100 });
  const by = Object.fromEntries(p.map(r => [r.pod, r]));
  const llama = by['llama-0'];
  assert.deepEqual([llama.job, llama.namespace, llama.owner, llama.class, llama.node, llama.gpuCount, llama.claim], ['llama-70b', 'serving', 'search', 'inference', 'node-a', 2, 'llama-0-gpus-7x2k']);
  assert.deepEqual(llama.devices.map(d => [d.node, d.gpu, d.device]), [['node-a', '0', 'gpu-0'], ['node-a', '1', 'gpu-1']]);
  assert.ok(llama.devices.every(d => /^GPU-/.test(d.uuid)));
  assert.equal(llama.start, Date.parse('2026-12-08T17:01:00Z') / 1000);
  const emb = by['embed-0'];
  assert.deepEqual([emb.job, emb.gpuCount, emb.partitions, emb.devices[0].profile, emb.devices[0].gpu], ['embedder', 0, 1, '1g.10gb', '0']);
  assert.match(emb.devices[0].uuid, /^MIG-/);
  // the device is gone from the slices: the placement keeps what the claim says (pool = node, device name), no UUID
  assert.deepEqual([by['ranker-0'].node, by['ranker-0'].devices[0].device, by['ranker-0'].devices[0].uuid], ['node-c', 'gpu-7', undefined]);
  // pending claims place nothing; a claim without its Pod object still names the pod
  assert.equal(p.length, 3);
  const o = objs(); o.pods = [];
  assert.equal(Dra.draPlacements(o).find(r => r.pod === 'llama-0').job, 'llama-0');
});

test('report: free per node (a GPU with a MIG device taken is not free), pending claims and why, devices that are gone', () => {
  const r = Dra.draReport(objs());
  assert.deepEqual(r.totals, { nodes: 3, gpus: 19, gpusFree: 16, partitions: 2, partitionsFree: 1, claims: 5, allocated: 3, pending: 2, stale: 1 });
  assert.deepEqual(r.nodes.map(n => [n.node, n.gpusFree, n.gpus, n.partitionsFree]), [['node-a', 6, 8, 0], ['node-b', 3, 4, 1], ['node-c', 7, 7, 0]]);
  const train = r.pending.find(p => p.claim === 'train-0-gpus-m2n4'), nb = r.pending.find(p => p.claim === 'notebook-gpus-4f5g');
  assert.equal(train.fits, false);
  assert.equal(train.reason, 'needs 8 gpu.nvidia.com on one node; the most free on one node is 7 (node-c)');
  assert.equal(nb.fits, true);
  assert.deepEqual(r.stale, [{ claim: 'ranker-0-gpus-h3j9', namespace: 'serving', device: 'gpu-7', driver: 'gpu.nvidia.com', pool: 'node-c', pods: ['ranker-0'] }]);
});

test('report: a whole GPU taken frees none of its MIG devices; classes, firstAvailable, All, selectors and unknown classes', () => {
  const o = objs();
  const claim = (name, requests, results) => ({ kind: 'ResourceClaim', metadata: { name, namespace: 'x' }, spec: { devices: { requests } }, ...(results ? { status: { allocation: { devices: { results } }, reservedFor: [] } } : {}) });
  o.claims = [claim('whole', [{ name: 'g', exactly: { deviceClassName: 'gpu.nvidia.com' } }], [{ request: 'g', driver: 'gpu.nvidia.com', pool: 'node-b', device: 'gpu-0' }])];
  let r = Dra.draReport(o);
  assert.deepEqual([r.nodes[1].gpusFree, r.nodes[1].partitionsFree], [3, 0]);
  o.claims.push(
    claim('mig-or-gpu', [{ name: 'g', firstAvailable: [{ name: 'mig', deviceClassName: 'mig.nvidia.com' }, { name: 'full', deviceClassName: 'gpu.nvidia.com', count: 2 }] }]),
    claim('all-on-a-node', [{ name: 'g', exactly: { deviceClassName: 'gpu.nvidia.com', allocationMode: 'All' } }]),
    claim('fancy', [{ name: 'g', exactly: { deviceClassName: 'gpu.nvidia.com', selectors: [{ cel: { expression: "device.capacity['gpu.nvidia.com'].memory.compareTo(quantity('80Gi')) >= 0" } }] } }]),
    claim('unknown', [{ name: 'g', exactly: { deviceClassName: 'fpga.example.com' } }]),
    claim('v1beta1', [{ name: 'g', deviceClassName: 'gpu.nvidia.com', count: 9 }]));
  r = Dra.draReport(o);
  const p = Object.fromEntries(r.pending.map(x => [x.claim, x]));
  assert.equal(p['mig-or-gpu'].fits, true, 'the second alternative fits');
  assert.deepEqual(p['mig-or-gpu'].requests, [{ name: 'g', classes: ['mig.nvidia.com', 'gpu.nvidia.com'], count: 1 }]);
  assert.equal(p['all-on-a-node'].fits, true);
  assert.equal(p['all-on-a-node'].requests[0].count, 'All');
  assert.equal(p.fancy.fits, true);
  assert.match(p.fancy.reason, /selectors may still rule them out/);
  assert.match(p.fancy.notes[0], /1 CEL selector\(s\): free counts ignore them/);
  assert.equal(p.unknown.reason, 'no class it asks for could be evaluated');
  assert.match(p.unknown.notes[0], /fpga\.example\.com: its selector is not one this report can evaluate/);
  assert.equal(p.v1beta1.reason, 'needs 9 gpu.nvidia.com on one node; the most free on one node is 8 (node-a)');
  // a class the input doesn't hold and that is not a known one; a class whose CEL is more than driver and type
  assert.deepEqual(Dra.classSelector({ spec: { selectors: [{ cel: { expression: "device.driver == 'gpu.amd.com'" } }] } }), { driver: 'gpu.amd.com' });
  assert.equal(Dra.classSelector({ spec: { selectors: [{ cel: { expression: "device.driver == 'gpu.nvidia.com' && device.attributes['gpu.nvidia.com'].productName == 'H100'" } }] } }), null);
  assert.equal(Dra.classSelector({ spec: {} }), null);
});

test('other drivers: AMD and TPU devices read as whole devices; a device with parentUUID is a partition', () => {
  const slice = { kind: 'ResourceSlice', spec: { driver: 'gpu.amd.com', nodeName: 'mi300-a01', pool: { name: 'mi300-a01', generation: 1 }, devices: [
    { name: 'gpu-56-184', attributes: { cardIndex: { int: 56 }, productName: { string: 'AMD Instinct MI300X' } }, capacity: { memory: { value: '196592Mi' } } },
    { name: 'gpu-56-184-cpx-1', attributes: { cardIndex: { int: 56 }, uuid: { string: 'p1' }, parentUUID: { string: 'u56' } } }] } };
  const inv = Dra.draInventory({ slices: [slice], claims: [], classes: [], pods: [] }, { t: 1 })[0];
  assert.deepEqual([inv.vendor, inv.kind, inv.devices, inv.partitions, inv.sku, inv.deviceMemGB, inv.gpus[0].gpu], ['amd', 'gpu', 1, 1, 'AMD Instinct MI300X', 192, '56']);
  const tpu = Dra.draInventory({ slices: [{ kind: 'ResourceSlice', spec: { driver: 'tpu.google.com', nodeName: 't1', pool: { name: 't1' }, devices: [{ name: 'tpu-0' }] } }], claims: [], classes: [], pods: [] })[0];
  assert.deepEqual([tpu.vendor, tpu.kind, tpu.devices], ['google', 'tpu', 1]);
});

test('CLI: fleetops dra as text and JSON; data import dra stores inventory and placements, and PCI resolves to a GPU', async () => {
  const t = run(['dra', FIX]);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /^3 node\(s\): 16\/19 GPUs free, 1\/2 partitions free; 5 claim\(s\): 3 allocated, 2 pending, 1 on a device that is gone/);
  assert.match(t.stdout, /serving\/ranker-0-gpus-h3j9 {2}node-c\/gpu-7 {2}pods: ranker-0/);
  assert.match(t.stdout, /✗ research\/train-0-gpus-m2n4 since 2026-12-08T16:00:00Z: needs 8 gpu\.nvidia\.com on one node/);
  assert.equal(JSON.parse(run(['dra', FIX, '--json']).stdout).dra.totals.stale, 1);
  assert.notEqual(run(['dra']).status, 0);
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fo-dra-')), 's');
  const im = run(['data', 'import', 'dra', FIX, '--store', dir, '--t', '2026-12-08T18:00:00Z']);
  assert.equal(im.status, 0, im.stderr);
  assert.match(im.stderr, /1 claim\(s\) hold a device no ResourceSlice publishes/);
  assert.match(im.stderr, /1 pending claim\(s\) no node can satisfy/);
  const store = await openStore(dir);
  assert.deepEqual(store.query('inventory', {}).map(r => [r.node, r.devices, r.source]), [['node-a', 8, 'dra'], ['node-b', 4, 'dra'], ['node-c', 7, 'dra']]);
  assert.deepEqual(store.query('placement', {}).map(r => r.job).sort(), ['embedder', 'llama-70b', 'ranker']);
  assert.equal(pciMap(store)['node-a']['0000:38:00.0'], '2');
  assert.equal(sniff('k8s/dra.json', text), 'dra');
  assert.equal(sniff('anything.json', text.slice(0, 64 * 1024)), 'dra');
});
