// fleetops dra-health: Kubernetes' own view of device health and taints (DRA) against the fleet's evidence.
// tests/fixtures/dra-health.json is a `kubectl get resourceslices,resourceclaims,devicetaintrules,pods -A -o json` List
// in the shapes of Kubernetes resource.k8s.io/v1 (1.37: device taints, tolerations and DeviceTaintRule, stable) and the
// NVIDIA DRA driver's GPU health checking guide (taint keys gpu.nvidia.com/xid, gpu-lost and unmonitored; pod status
// allocatedResourcesStatus with resourceIDs k8s.gpu.nvidia.com/claim=<claim uid>-<device>).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as Dra from '../src/adapters/dra.mjs';
import { draHealth, rulesYaml, taintRule, RULE_KEY } from '../src/dra-health.mjs';
import { openStore } from '../src/store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), FIX = path.join(here, 'fixtures', 'dra-health.json'), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const objs = () => Dra.draObjects(fs.readFileSync(FIX, 'utf8'));
const AT = Date.parse('2026-12-09T12:00:00Z') / 1000, H = 3600;
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
const ids = r => r.findings.map(f => f.id);
const one = (r, id, pred = () => true) => r.findings.find(f => f.id === id && pred(f));
const U = (n, i) => `GPU-${n === 'a' ? 'aa' : 'bb'}00000${i}-1111-4222-8333-44445555666${i}`;

test('reads taints (slice and rule), rules, tolerations; the existing dra report is unchanged', () => {
  const o = objs();
  assert.deepEqual([o.slices.length, o.claims.length, o.pods.length, o.rules.length], [3, 4, 5, 3]);
  const t = Dra.sliceTaints(o);
  assert.deepEqual(t.get('gpu.nvidia.com/node-a/gpu-0'), [{ key: 'gpu.nvidia.com/xid', value: '79', effect: 'NoSchedule', timeAdded: Date.parse('2026-12-09T11:40:00Z') / 1000, source: 'slice' }]);
  assert.equal(t.has('gpu.nvidia.com/node-a/gpu-1'), false);
  const r = Dra.ruleOf(o.rules[1]);
  assert.deepEqual([r.name, r.taint.effect, r.eviction.inProgress, r.eviction.message], ['drain-node-b-gpu-0', 'NoExecute', true, '1 pod pending eviction, 0 evicted']);
  // the report `fleetops dra` prints has the same keys as before
  assert.deepEqual(Object.keys(Dra.draReport(o)), ['totals', 'nodes', 'pending', 'stale']);
});

test('tolerations: Exists and Equal, effect filters, an empty toleration matches every taint', () => {
  const t = { key: 'gpu.nvidia.com/xid', value: '79', effect: 'NoSchedule' };
  assert.equal(Dra.tolerates({ key: 'gpu.nvidia.com/xid', operator: 'Exists' }, t), true);
  assert.equal(Dra.tolerates({ key: 'gpu.nvidia.com/xid', operator: 'Equal', value: '79' }, t), true);
  assert.equal(Dra.tolerates({ key: 'gpu.nvidia.com/xid', value: '48' }, t), false);
  assert.equal(Dra.tolerates({ key: 'gpu.nvidia.com/xid', operator: 'Exists', effect: 'NoExecute' }, t), false);
  assert.equal(Dra.tolerates({ key: 'other', operator: 'Exists' }, t), false);
  assert.equal(Dra.tolerates({ operator: 'Exists' }, t), true);
  assert.equal(Dra.tolerates({}, t), true);
  assert.equal(Dra.tolerates({ operator: 'Exists', effect: 'NoSchedule' }, { ...t, effect: 'NoExecute' }), false);
});

test('rule selectors: a field left out matches any; an empty selector matches all; no selector matches none', () => {
  const dev = { driver: 'gpu.nvidia.com', pool: 'node-a', name: 'gpu-1' };
  assert.equal(Dra.ruleSelects({ spec: { deviceSelector: { pool: 'node-a' } } }, dev), true);
  assert.equal(Dra.ruleSelects({ spec: { deviceSelector: { pool: 'node-b' } } }, dev), false);
  assert.equal(Dra.ruleSelects({ spec: { deviceSelector: {} } }, dev), true);
  assert.equal(Dra.ruleSelects({ spec: {} }, dev), false);
});

test('without a store: what Kubernetes says, worst first, and the evidence check is "not checked", not a pass', () => {
  const r = draHealth(objs(), { at: AT });
  assert.equal(r.checks.storeEvidence, 'not checked');
  assert.deepEqual(r.rules, []);
  assert.deepEqual(ids(r), ['unhealthy-in-use', 'unhealthy-in-use', 'noexecute-tolerated', 'eviction-stuck', 'stranded', 'health-unknown', 'advisory-taint', 'dry-run-rule', 'tolerates-all']);
  // the NVIDIA resourceID claim=<uid>-gpu-0 resolves to node-a/gpu-0
  const u = one(r, 'unhealthy-in-use', f => f.device);
  assert.deepEqual([u.device, u.pods], ['gpu.nvidia.com/node-a/gpu-0', ['serving/chat-0']]);
  assert.match(u.message, /fatal XID 79/);
  assert.match(u.action, /^drain node-a\/gpu-0 through gpu-health's approvals/);
  // an ID no device matches is reported, never dropped
  const odd = one(r, 'unhealthy-in-use', f => !f.device);
  assert.equal(odd.resourceID, 'example.com/odd-device-7');
  assert.deepEqual(r.unresolved.map(x => [x.pod, x.health]), [['odd-0', 'Unhealthy']]);
  // a Job that tolerates a NoExecute rule: checkpoint and requeue
  const nx = one(r, 'noexecute-tolerated');
  assert.deepEqual([nx.device, nx.pods, nx.taint.rule], ['gpu.nvidia.com/node-a/gpu-1', ['research/train-0'], 'evict-node-a-gpu-1']);
  assert.match(nx.action, /^checkpoint and requeue research\/train-0/);
  assert.match(one(r, 'eviction-stuck').message, /drain-node-b-gpu-0 has been evicting for 50 min/);
  const s = one(r, 'stranded');
  assert.deepEqual([s.devices, s.gpus], [['gpu.nvidia.com/node-c/gpu-0'], 1]);
  assert.match(s.message, /store was not checked/);
  assert.match(s.action, /rollout restart daemonset\/dra-driver-nvidia-gpu-kubelet-plugin/);
  assert.deepEqual(one(r, 'health-unknown').devices, ['gpu.nvidia.com/node-c/gpu-1']);
  assert.match(one(r, 'advisory-taint').message, /XID 13, non-fatal/);
  assert.match(one(r, 'dry-run-rule').message, /1 pod would be evicted in 1 namespace/);
  assert.equal(one(r, 'tolerates-all').claim, 'serving/embed-0-gpu');
  assert.deepEqual(r.totals, { devices: 10, partitions: 1, tainted: { NoSchedule: 2, NoExecute: 2, None: 4 }, unhealthy: 2, unknown: 1, podsAffected: 5, gpusStranded: 1, rules: 3, untaintedFaulty: 0 });
});

test('an eviction still in progress inside --stuck is a note, past it critical', () => {
  const at = Date.parse('2026-12-09T11:15:00Z') / 1000;
  assert.equal(one(draHealth(objs(), { at }), 'eviction-in-progress').rule, 'drain-node-b-gpu-0');
  assert.equal(one(draHealth(objs(), { at }), 'eviction-stuck'), undefined);
  assert.equal(one(draHealth(objs(), { at: AT, stuckS: 2 * H }), 'eviction-in-progress').rule, 'drain-node-b-gpu-0');
});

test('a driver NoExecute taint the pod does not tolerate, older than --stuck: the eviction controller is not acting', () => {
  const o = objs();
  o.slices[1].spec.devices[1].taints = [{ key: 'example.com/bad', effect: 'NoExecute', timeAdded: '2026-12-09T10:30:00Z' }];
  o.claims.push({ kind: 'ResourceClaim', metadata: { name: 'x-gpu', namespace: 'serving', uid: 'u-x' }, spec: { devices: { requests: [{ name: 'gpu', exactly: { deviceClassName: 'gpu.nvidia.com' } }] } },
    status: { allocation: { devices: { results: [{ request: 'gpu', driver: 'gpu.nvidia.com', pool: 'node-b', device: 'gpu-1' }] } }, reservedFor: [{ resource: 'pods', name: 'x-0' }] } });
  o.pods.push({ kind: 'Pod', metadata: { name: 'x-0', namespace: 'serving' }, status: { phase: 'Running' } });
  const f = draHealth(o, { at: AT }).findings.filter(x => x.id === 'eviction-stuck' && x.device);
  assert.deepEqual(f.map(x => [x.device, x.pods]), [['gpu.nvidia.com/node-b/gpu-1', ['serving/x-0']]]);
  assert.match(f[0].message, /for 90 min/);
});

test('v1beta1 shapes: taints under basic, tolerations on the request, the claim:<name>/<request> status form', () => {
  const o = {
    slices: [{ kind: 'ResourceSlice', spec: { driver: 'gpu.example.com', nodeName: 'n1', pool: { name: 'n1', generation: 1 }, devices: [
      { name: 'gpu-0', basic: { attributes: { uuid: { string: 'GPU-x0' } }, taints: [{ key: 'example.com/ecc', effect: 'NoExecute' }] } },
      { name: 'gpu-1', basic: { attributes: { uuid: { string: 'GPU-x1' } } } }] } }],
    claims: [{ kind: 'ResourceClaim', metadata: { name: 'c0', namespace: 'd' }, spec: { devices: { requests: [{ name: 'g', deviceClassName: 'gpu.example.com', tolerations: [{ key: 'example.com/ecc', operator: 'Exists' }] }] } },
      status: { allocation: { devices: { results: [{ request: 'g', driver: 'gpu.example.com', pool: 'n1', device: 'gpu-0' }] } }, reservedFor: [{ name: 'p0' }] } },
    { kind: 'ResourceClaim', metadata: { name: 'c1', namespace: 'd' }, spec: { devices: { requests: [{ name: 'g', deviceClassName: 'gpu.example.com' }] } },
      status: { allocation: { devices: { results: [{ request: 'g', driver: 'gpu.example.com', pool: 'n1', device: 'gpu-1' }] } }, reservedFor: [{ name: 'p1' }],
        devices: [{ driver: 'gpu.example.com', pool: 'n1', device: 'gpu-1', conditions: [{ type: 'Ready', status: 'False', reason: 'DeviceError' }] }] } }],
    pods: [{ kind: 'Pod', metadata: { name: 'p0', namespace: 'd' }, status: { phase: 'Running' } },
      { kind: 'Pod', metadata: { name: 'p1', namespace: 'd' }, status: { phase: 'Running', resourceClaimStatuses: [{ name: 'gpu', resourceClaimName: 'c1' }],
        containerStatuses: [{ name: 'm', allocatedResourcesStatus: [{ name: 'claim:gpu/g', resources: [{ resourceID: 'opaque-1', health: 'Unhealthy' }] }] }] } }],
  };
  const r = draHealth(o, { at: 1 });
  assert.deepEqual(one(r, 'noexecute-tolerated').pods, ['d/p0']);
  assert.deepEqual(one(r, 'unhealthy-in-use').device, 'gpu.example.com/n1/gpu-1');
  assert.equal(one(r, 'device-condition').claim, 'd/c1');
  assert.deepEqual(r.unresolved, []);
});

async function seed({ inventoryB = false } = {}) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fo-drahealth-')), 's'), s = await openStore(dir);
  const inv = n => ({ t: AT - 20 * H, node: `node-${n}`, vendor: 'nvidia', kind: 'gpu', sku: 'H100', devices: n === 'a' ? 4 : 2,
    gpus: Array.from({ length: n === 'a' ? 4 : 2 }, (_, i) => ({ gpu: String(i), uuid: U(n, i), pci: `0000:${(0x18 + i * 0x10).toString(16)}:00.0` })), source: 'nvidia-smi' });
  s.append('inventory', [inv('a'), ...(inventoryB ? [inv('b')] : [])]);
  s.append('health', [
    { t: AT - 2 * H, key: 'node-a/2', node: 'node-a', gpu: '2', from: 'suspect', to: 'quarantined', why: 'dbe' },
    { t: AT - H, key: 'node-c/3', node: 'node-c', gpu: '3', from: 'burnin', to: 'serving', why: 'passed' },
  ]);
  const nv = (t, node, healthy, ents) => ({ t, node, code: 'nvsentinel:GpuMemWatch', class: 'ecc', severity: healthy ? 'info' : 'hard', healthy, source: 'nvsentinel', check: 'GpuMemWatch',
    nvsentinel: { check: 'gpu-health-monitor|GpuMemWatch|GPU|', codes: ['DCGM_FR_VOLATILE_DBE_DETECTED'], ids: ents, any: true } });
  s.append('log', [
    // an open NVSentinel fault on node-a GPU 3, by UUID
    Object.assign(nv(AT - 3 * H, 'node-a', false, [`GPU_UUID=${U('a', 3)}`]), { gpuUuid: U('a', 3) }),
    // node-b GPU 0's fault was cleared by a later healthy event
    Object.assign(nv(AT - 5 * H, 'node-b', false, [`GPU_UUID=${U('b', 0)}`]), { gpuUuid: U('b', 0) }),
    Object.assign(nv(AT - 4 * H, 'node-b', true, [`GPU_UUID=${U('b', 0)}`]), { gpuUuid: U('b', 0) }),
    // a GPU off the bus on node-b, by PCI address only
    { t: AT - H, node: 'node-b', pci: '0000:28:00.0', code: 'xid79', class: 'bus', severity: 'hard', msg: 'NVRM: Xid (PCI:0000:28:00): 79, GPU has fallen off the bus', source: 'kernel' },
    // the GPU node-c's driver calls lost really is
    { t: AT - 30 * H + 3600 * 8, node: 'node-c', gpu: '0', code: 'xid79', class: 'bus', severity: 'hard', msg: 'fallen off the bus', source: 'kernel' },
    // a fault from before node-c GPU 3 went back into service: no longer evidence
    { t: AT - 6 * H, node: 'node-c', gpu: '3', code: 'xid48', class: 'ecc', severity: 'hard', msg: 'DBE', source: 'kernel' },
  ]);
  return s;
}

test('with a store: faulty GPUs nothing taints get a DeviceTaintRule (effect None); by UUID, by PCI, and through inventory', async () => {
  const s = await seed(), r = draHealth(objs(), { at: AT, store: s, lookbackS: 30 * H });
  assert.equal(r.checks.storeEvidence, 'checked');
  const f = r.findings.filter(x => x.id === 'evidence-untainted');
  assert.deepEqual(f.map(x => [x.device, x.evidence[0].kind]), [
    ['gpu.nvidia.com/node-a/gpu-2', 'gpu-health'], ['gpu.nvidia.com/node-a/gpu-3', 'nvsentinel'], ['gpu.nvidia.com/node-b/gpu-1', 'xid']]);
  assert.ok(f.every(x => x.severity === 'high'));
  // node-b GPU 1's MIG partition is open to claims too: a rule for each
  assert.deepEqual(r.rules.map(x => x.manifest.spec.deviceSelector.device), ['gpu-2', 'gpu-3', 'gpu-1', 'gpu-1-mig-1g.10gb-19-0']);
  const m = r.rules[0].manifest;
  assert.deepEqual([m.apiVersion, m.kind, m.metadata.name, m.spec.taint], ['resource.k8s.io/v1', 'DeviceTaintRule', 'aiinfra-unhealthy-node-a-gpu-2', { key: RULE_KEY, value: 'gpu-health', effect: 'None' }]);
  // the cleared NVSentinel fault, the fault before a return to service: no finding
  assert.equal(f.some(x => /node-b\/gpu-0|node-c\/gpu-3/.test(x.device)), false);
  // node-c GPU 0's taint is backed by evidence: not stranded
  assert.equal(one(r, 'stranded'), undefined);
  assert.equal(r.totals.untaintedFaulty, 3);
  // already tainted (node-a GPU 0, xid 79): no rule for it
  assert.equal(r.rules.some(x => x.device.endsWith('node-a/gpu-0')), false);
});

test('with a store: node-b in the inventory resolves the PCI log the same way; a quiet store leaves the stranded taint stranded', async () => {
  const s = await seed({ inventoryB: true }), r = draHealth(objs(), { at: AT, store: s, lookbackS: 30 * H });
  assert.ok(one(r, 'evidence-untainted', x => x.device === 'gpu.nvidia.com/node-b/gpu-1'));
  const empty = await openStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fo-drahealth-')), 'e'));
  const q = draHealth(objs(), { at: AT, store: empty });
  assert.match(one(q, 'stranded').message, /the store has no fault evidence/);
  assert.deepEqual(q.rules, []);
});

test('the rules as YAML: a comment saying why and what to change, then the manifest', () => {
  const dev = { driver: 'gpu.nvidia.com', pool: 'node-a', name: 'gpu-2' };
  const y = rulesYaml([{ why: 'node-a/gpu-2: gpu-health quarantined', manifest: taintRule(dev, [{ kind: 'gpu-health', detail: 'quarantined', t: 1 }]) }]);
  assert.match(y, /^# node-a\/gpu-2: gpu-health quarantined\n# Effect None is a dry run/);
  assert.match(y, /kind: DeviceTaintRule\n/);
  assert.match(y, /deviceSelector:\n {4}driver: gpu.nvidia.com\n {4}pool: node-a\n {4}device: gpu-2\n/);
  assert.match(y, /taint:\n {4}key: aiinfra.dev\/unhealthy\n {4}value: gpu-health\n {4}effect: None\n/);
});

test('CLI: text, --json, --emit, and a usage error without a file or slices', async () => {
  const t = run(['dra-health', FIX, '--at', '2026-12-09T12:00:00Z']);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /fleet evidence: not checked/);
  assert.match(t.stdout, /CRITICAL unhealthy-in-use: node-a\/gpu-0/);
  const s = await seed(), dir = path.dirname(s.dir), emit = path.join(dir, 'rules.yaml');
  const j = run(['dra-health', FIX, '--at', '2026-12-09T12:00:00Z', '--store', s.dir, '--lookback', '30h', '--emit', emit, '--json']);
  assert.equal(j.status, 0, j.stderr);
  const r = JSON.parse(j.stdout).draHealth;
  assert.equal(r.rules.length, 4);
  assert.equal(fs.readFileSync(emit, 'utf8').split('---\n').length, 4);
  assert.equal(run(['dra-health']).status, 1);
  const none = path.join(dir, 'empty.json'); fs.writeFileSync(none, '{"kind":"List","items":[]}');
  assert.match(run(['dra-health', none]).stderr, /no ResourceSlice/);
  assert.match(run(['dra-health', FIX, '--store', path.join(dir, 'nope')]).stderr, /no store at/);
});
