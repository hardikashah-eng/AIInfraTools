// Faults where the hardware is fine: a fabric manager that doesn't match the driver, a used-up file quota, a device
// plugin that offers no GPUs, a health check with a wrong limit. Each from the real tools' output through the adapters
// to the diagnosis, next to look-alikes that must not get the same answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MemStore } from '../src/memstore.mjs';
import { DataStore } from '../src/store.mjs';
import { validate } from '../src/schema.mjs';
import * as Logs from '../src/adapters/logs.mjs';
import * as Live from '../src/adapters/live.mjs';
import * as Storage from '../src/adapters/storage.mjs';
import { sniff } from '../src/bundle.mjs';
import { diagnose } from '../src/rca.mjs';
import { detectNodesOut } from '../src/config-faults.mjs';
import { groupIncidents } from '../src/detect.mjs';
import { plan, AGENT_DEFAULTS } from '../src/agent.mjs';
import { loadConfig } from '../../gpu-health/src/config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), cli = path.join(here, '..', 'tools', 'fleetops.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fleetops-cfg-'));
const H = 3600, T0 = Date.UTC(2026, 10, 23, 10, 0, 0) / 1000, INC = { symptom: 'job-failures', from: T0, to: T0 + H };
const iso = t => new Date(t * 1000).toISOString().replace('.000Z', 'Z');
const NODES = Array.from({ length: 12 }, (_, i) => `n${String(i + 1).padStart(2, '0')}`);
const rules = d => d.hypotheses.map(h => `${h.rule} ${h.score.toFixed(2)}`).join(' | ');
const get = (d, rule) => d.hypotheses.find(h => h.rule === rule);

// 12 nodes, 3 leaf switches; four owners; a good day before, then `fail` = { node: [count, owner?] }
function fleet({ fail = {}, records = {} } = {}) {
  const s = new MemStore(), owners = ['u1', 'u2', 'u3', 'u4'], placements = [], jobs = [];
  s.append('topology', NODES.map((n, i) => ({ t: T0 - 30 * 86400, kind: 'ib', from: n, to: `switch:leaf-${Math.floor(i / 4) + 1}` })));
  s.append('inventory', NODES.map(n => ({ t: T0 - 86400, node: n, vendor: 'nvidia', kind: 'gpu', sku: 'H100', devices: 8, versions: { driver: '570.124.06' } })));
  let k = 0;
  const job = (n, t, status, o) => { const id = `j${k++}`, owner = o || owners[k % 4], devices = [{ node: n, gpu: '0' }]; placements.push({ t: t - 600, job: id, owner, namespace: `ns-${owner}`, start: t - 600, devices }); jobs.push({ t, job: id, status, cause: 'unknown', start: t - 600, end: t, devices, gpus: 1 }); return id; };
  for (const n of NODES) for (let i = 0; i < 4; i++) job(n, T0 - 20 * H + i * 3000, 'ok');
  for (const n of NODES) job(n, T0 + 1800, 'ok');
  const failed = [];
  for (const [n, [c, o]] of Object.entries(fail)) for (let i = 0; i < c; i++) failed.push({ id: job(n, T0 + 300 + i * 200, 'failed', o), node: n, t: T0 + 300 + i * 200 });
  s.append('placement', placements); s.append('job', jobs);
  for (const [kind, rs] of Object.entries(records)) { for (const r of rs) assert.deepEqual(validate(kind, r), [], JSON.stringify(r)); s.append(kind, rs); }
  return { s, failed };
}

// ---------- fabric manager ----------

// as nv-fabricmanager and systemd write them (NVIDIA developer forum, thread 234955)
const FM = (host, t, fm = '570.86.15', drv = '570.124.06') => `${iso(t)} ${host} systemd[1]: Starting NVIDIA fabric manager service...
${iso(t)} ${host} nv-fabricmanager[4483]: fabric manager NVIDIA GPU driver interface version ${fm} don't match with driver version ${drv}. Please update with matching NVIDIA driver package.
${iso(t)} ${host} systemd[1]: nvidia-fabricmanager.service: Failed with result 'exit-code'.`;
const FM_OK = (host, t) => `${iso(t)} ${host} nv-fabricmanager[2941]: Successfully configured all the available NVSwitches to route GPU NVLink traffic.`;

test('fabric manager: its log in journal and file format; the healthy line is kept because it ends the fault', () => {
  const r = Logs.kernelLog(FM('n03', T0 - 60) + '\n' + FM_OK('n03', T0));
  assert.deepEqual(r.map(x => [x.code, x.source]), [['fabric_manager_mismatch', 'fabricmanager'], ['fabric_manager_failed', 'fabricmanager'], ['fabric_manager_ok', 'fabricmanager']]);
  assert.deepEqual([r[0].fabricManager, r[0].driver, r[0].t], ['570.86.15', '570.124.06', T0 - 60]);
  const file = Logs.kernelLog("[Apr 02 2025 15:45:55] [ERROR] [tid 11713] fabric manager NVIDIA GPU driver interface version 535.230.02 don't match with driver version 535.216.01. Please update with matching NVIDIA driver package.", { node: 'gpu-1' });
  assert.deepEqual([file[0].driver, file[0].t], ['535.216.01', Date.UTC(2025, 3, 2, 15, 45, 55) / 1000]);
  assert.equal(sniff('fabricmanager.log', FM('n03', T0)), 'kernel-log');
  // both wordings of CUDA's error 802, and it is not counted as the tenant's own error
  for (const l of ["test-8x-gpu:1815005:1815050 [1] transport/nvls.cc:254 NCCL WARN Cuda failure 802 'system not yet initialized'", 'UserWarning: CUDA initialization: Unexpected error from cudaGetDeviceCount(). Error 802: system not yet initialized (Triggered internally at CUDAFunctions.cpp:109.)']) {
    const x = Logs.ncclLog(l, { node: 'n03', t: T0 }); assert.deepEqual([x[0].code, x[0].class], ['cuda_not_ready', 'node']);
  }
});

test('fabric manager: a mismatch left by a driver update days ago explains the failures on that node, over "bad node"', () => {
  const t = T0 - 3 * 86400, { s, failed } = fleet({ fail: { n03: [6] } });
  s.append('log', Logs.kernelLog(FM('n03', t)));
  s.append('log', Logs.ncclLog('RuntimeError: CUDA error: system not yet initialized', { node: 'n03', job: failed[0].id, t: failed[0].t }));
  s.append('change', [{ t: t - 60, kind: 'driver', target: 'n03', summary: 'driver 570.86.15 → 570.124.06', id: 'n03:driver' }]);
  const d = diagnose(s, INC), h = d.hypotheses[0];
  assert.equal(h.rule, 'fabric-manager', rules(d)); assert.equal(d.confidence, 'high', rules(d));
  assert.match(h.title, /Fabric manager 570\.86\.15 does not match driver 570\.124\.06 on n03/);
  assert.ok(h.evidence.some(e => /driver change on n03/.test(e.what)) && h.evidence.some(e => /6 of 6 failed jobs ran there/.test(e.what)));
  assert.match(h.verify[1], /exact version \(570\.124\.06\)/);
  assert.deepEqual(h.targets, { nodes: ['n03'], driver: '570.124.06', fabricManager: '570.86.15' });
});

test('fabric manager: silent when it was repaired before, when another node has it, and weaker beside a real GPU fault', () => {
  const ok = fleet({ fail: { n03: [6] } }).s;
  ok.append('log', Logs.kernelLog(FM('n03', T0 - 5 * H) + '\n' + FM_OK('n03', T0 - 4 * H)));
  assert.equal(get(diagnose(ok, INC), 'fabric-manager'), undefined, 'it started again before the incident');
  const driverBack = fleet({ fail: { n03: [6] } }).s;
  driverBack.append('log', Logs.kernelLog(FM('n03', T0 - 5 * H)));
  driverBack.append('inventory', [{ t: T0 - 2 * H, node: 'n03', vendor: 'nvidia', kind: 'gpu', versions: { driver: '570.86.15' } }]);
  assert.equal(get(diagnose(driverBack, INC), 'fabric-manager'), undefined, 'the driver was rolled back to match');
  const other = fleet({ fail: { n03: [6] } }).s;
  other.append('log', Logs.kernelLog(FM('n09', T0 - 5 * H)));
  assert.equal(get(diagnose(other, INC), 'fabric-manager'), undefined, 'n09 has it, and nothing failed on n09');
  const during = fleet({ fail: { n03: [6] } }).s;
  during.append('log', Logs.kernelLog(FM('n03', T0 - 5 * H) + '\n' + FM_OK('n03', T0 + 3000)));
  assert.equal(diagnose(during, INC).hypotheses[0].rule, 'fabric-manager', 'repaired during the incident: still its cause');
  const both = fleet({ fail: { n03: [6] } }).s;
  both.append('log', Logs.ncclLog('CUDA error: system not yet initialized', { node: 'n03', t: T0 + 300 }));
  both.append('log', Logs.kernelLog('2026-11-23T10:01:00Z n03 kernel: NVRM: Xid (PCI:0000:3b:00): 79, pid=1, GPU has fallen off the bus.'));
  const d = diagnose(both, INC);
  assert.equal(d.hypotheses[0].rule, 'hardware', rules(d)); assert.match(get(d, 'fabric-manager').against[0], /n03 also logged a hardware fault: xid79/);
});

// ---------- quotas ----------

// the columns of lfs' print_quota, with the older header names; the wrapped one below has the newer (bquota, blimit …)
const LFS = (files, limit, kb = 195312500000) => `Disk quotas for prj 1042 (pid 1042):
     Filesystem  kbytes   quota   limit   grace   files   quota   limit   grace
       /scratch ${kb}       0 488281250000       - ${files}       0 ${limit}       -`;

test('quota: lfs quota in both headers and wrapped, df with inodes, and the errors of both kinds', () => {
  const [q] = Storage.lustreQuota(LFS('2000000*', 2000000), { owner: 'u1', t: T0 });
  assert.deepEqual(q, { t: T0, fs: '/scratch', scope: 'project', id: '1042', owner: 'u1', bytesUsed: 2e14, bytesLimit: 5e14, filesUsed: 2000000, filesLimit: 2000000, source: 'lfs-quota' });
  assert.deepEqual(validate('quota', q), []);
  const wrapped = Storage.lustreQuota(`Disk quotas for usr alice (uid 7001):
      Filesystem  kbytes  bquota  blimit  bgrace   files  iquota  ilimit  igrace
/mnt/a/very/long/mount/point
                  [1024]       0       0       -      12      10       0       -`, { t: T0 });
  assert.deepEqual([wrapped[0].fs, wrapped[0].scope, wrapped[0].id, wrapped[0].bytesUsed, wrapped[0].bytesLimit, wrapped[0].filesLimit], ['/mnt/a/very/long/mount/point', 'user', 'alice', 1048576, undefined, 10]);
  assert.throws(() => Storage.lustreQuota(LFS(1, 2).replace('kbytes', '  used')), /without -h/);
  const df = Storage.dfFiles(`Filesystem     Type    Inodes   IUsed    1B-blocks        Used Mounted on
/dev/nvme0n1p2 ext4  16777216 16777216 270553174016  8600883200 /var/lib
tmpfs          tmpfs  2059151      14  16868569088       24576 /dev/shm
/dev/sdb1      btrfs        0       0 270553174016  8600883200 /data disk`, { node: 'n01', t: T0 });
  assert.deepEqual(df.map(x => [x.fs, x.filesUsed, x.filesLimit]), [['/var/lib', 16777216, 16777216], ['/data disk', undefined, undefined]]);
  const e = (l, o = {}) => Logs.ncclLog(l, { node: 'n01', t: T0, ...o })[0];
  assert.deepEqual([e("OSError: [Errno 28] No space left on device: '/scratch/u1/ckpt/model.pt'").code, e("OSError: [Errno 28] No space left on device: '/scratch/u1/ckpt/model.pt'").path], ['no_space', '/scratch/u1/ckpt/model.pt']);
  assert.deepEqual([e('cp: error writing /scratch/u1/a.bin: Disk quota exceeded').code, e('cp: error writing /scratch/u1/a.bin: Disk quota exceeded').path], ['quota_exceeded', '/scratch/u1/a.bin']);
  assert.equal(e('n01:1:1 [0] misc/shmutils.cc:72 NCCL WARN Call to posix_fallocate failed : No space left on device').path, '/dev/shm', 'NCCL means its shared memory');
  assert.equal(sniff('q.txt', LFS(1, 2)), 'lfs-quota');
  assert.equal(sniff('df.txt', 'Filesystem     Type    Inodes   IUsed    1B-blocks        Used Mounted on\n/dev/sda1 ext4 1 1 1 1 /\n'), 'df');
});

const noSpace = (failed, p = '/scratch/u1/ckpt/step_77000/model.pt', err = '[Errno 28] No space left on device') => failed.flatMap(f => Logs.ncclLog(`OSError: ${err}: '${p}'`, { node: f.node, job: f.id, t: f.t }));

test('quota: one team\'s jobs fail with space free; the file count is named, and "their workload" comes second', () => {
  const { s, failed } = fleet({ fail: { n01: [3, 'u1'], n05: [3, 'u1'], n09: [3, 'u1'] } });
  s.append('log', noSpace(failed.slice(0, 5)));
  s.append('quota', [...Storage.lustreQuota(LFS(2000000, 2000000), { owner: 'u1', t: T0 + 600 }), ...Storage.lustreQuota(LFS(500, 2000000).replace(/1042/g, '2001'), { owner: 'u2', t: T0 + 600 })]);
  const d = diagnose(s, INC), h = d.hypotheses[0];
  assert.equal(h.rule, 'quota-full', rules(d));
  assert.equal(h.title, "No files left in project 1042 (u1)'s quota on /scratch: 2,000,000 of 2,000,000 files, while only 40% of the space is used");
  assert.deepEqual([h.targets.owner, h.targets.id, h.targets.limit], ['u1', '1042', 'files']);
  assert.match(get(d, 'workload').against.join(), /a limit they ran into, not their code/);
});

test('quota: space, a full node disk, no numbers, room left, someone else\'s full quota, and NCCL\'s shared memory', () => {
  const run = (quota, logs) => { const x = fleet({ fail: { n01: [3, 'u1'], n05: [3, 'u1'] } }); x.s.append('log', logs ? logs(x.failed) : noSpace(x.failed)); if (quota) x.s.append('quota', quota); return diagnose(x.s, INC); };
  assert.match(run(Storage.lustreQuota(LFS(900, 2000000, 488281250000), { owner: 'u1', t: T0 })).hypotheses[0].title, /^No space left in project 1042 \(u1\)'s quota on \/scratch: 500 TB of 500 TB$/);
  const node = run(Storage.dfFiles('h\n/dev/sda1 ext4 1000 1000 1000000 400000 /\n/dev/sdb1 ext4 1000 20 1000000 400000 /var', { node: 'n01', t: T0 }), f => noSpace(f, '/tmp/build/x.o')).hypotheses[0];
  assert.match(node.title, /^No files left in \/ on n01: 1,000 of 1,000 files/, 'the longest mount above the path, not any full one');
  const blind = get(run(null), 'quota-full');
  assert.ok(blind.score < 0.6); assert.match(blind.title, /lack of space or files under \/scratch\/u1/); assert.match(blind.against[0], /no usage numbers/);
  const room = get(run(Storage.lustreQuota(LFS(900, 2000000), { owner: 'u1', t: T0 })), 'quota-full');
  assert.ok(room.score < blind.score); assert.match(room.against[0], /had room/);
  // two projects on the file system and no owners: the full one may be someone else's
  const unclear = get(run([...Storage.lustreQuota(LFS(2000000, 2000000), { t: T0 }), ...Storage.lustreQuota(LFS(5, 2000000).replace(/1042/g, '2001'), { t: T0 })]), 'quota-full');
  assert.ok(unclear.score < 0.6); assert.match(unclear.against[0], /project 1042 is full on \/scratch, but the store doesn't say whose/);
  const others = get(run(Storage.lustreQuota(LFS(2000000, 2000000), { owner: 'u3', t: T0 })), 'quota-full');
  assert.ok(others.score < 0.6, "u3's full quota does not explain u1's failures");
  const shm = run(Storage.lustreQuota(LFS(2000000, 2000000), { owner: 'u1', t: T0 }), f => f.flatMap(x => Logs.ncclLog('NCCL WARN Call to posix_fallocate failed : No space left on device', { node: x.node, job: x.id, t: x.t })));
  assert.equal(get(shm, 'quota-full'), undefined, rules(shm));
});

// ---------- device plugin ----------

const kNode = (name, { cap = 8, alloc = cap, labels = {}, spec = {}, extra = {}, ready = 'True' } = {}) => ({ kind: 'Node', metadata: { name, labels: { 'nvidia.com/gpu.product': 'NVIDIA-H100-80GB-HBM3', 'nvidia.com/gpu.count': '8', ...labels } }, spec,
  status: { capacity: { cpu: '96', ...(cap == null ? {} : { 'nvidia.com/gpu': String(cap) }), ...extra }, allocatable: { cpu: '95', ...(cap == null ? {} : { 'nvidia.com/gpu': String(alloc) }), ...extra }, conditions: [{ type: 'Ready', status: ready }], nodeInfo: {} } });

test('device plugin: nodes with GPUs and none to offer are found; planned, cordoned, MIG and never-registered ones are not', () => {
  const list = { items: [kNode('died', { alloc: 0 }), kNode('gone', { cap: 0 }), kNode('fine'), kNode('cordoned', { cap: 0, spec: { unschedulable: true } }), kNode('down', { cap: 0, ready: 'Unknown' }),
    kNode('upgrading', { cap: 0, labels: { 'nvidia.com/gpu-driver-upgrade-state': 'pod-restart-required' } }), kNode('paused', { cap: 0, labels: { 'nvidia.com/gpu.deploy.device-plugin': 'paused-for-driver-upgrade' } }),
    kNode('mig', { cap: 0, extra: { 'nvidia.com/mig-1g.10gb': '56' } }), kNode('dra', { cap: null }), { metadata: { name: 'cpu' }, status: { capacity: { cpu: '8' }, allocatable: { cpu: '8' } } }] };
  const r = Live.k8sGpusNotOffered(list, { t: T0 });
  assert.deepEqual(r.map(x => [x.node, x.offered, x.expected]), [['died', 0, 8], ['gone', 0, 8]]);
  for (const x of r) assert.deepEqual(validate('log', x), []);
  // an AMD node, whose plugin publishes amd.com/gpu: the same finding, and the same pause for its partitions
  const amd = (name, cap, alloc, extra = {}) => ({ metadata: { name, labels: {} }, status: { capacity: { 'amd.com/gpu': cap }, allocatable: { 'amd.com/gpu': alloc, ...extra } } });
  assert.deepEqual(Live.k8sGpusNotOffered({ items: [amd('mi300-1', '8', '0'), amd('mi300-2', '8', '8'), amd('mi300-3', '0', '0', { 'amd.com/cpx_nps4': '64' })] }, { t: T0 }).map(x => [x.node, x.resource, x.expected]), [['mi300-1', 'amd.com/gpu', 8]]);
});

test('device plugin: its log lines need its own prefix, so a job that prints the same words is not taken for it', () => {
  const k = l => (Logs.ncclLog(`2026-11-23T10:00:05.123456789Z ${l}`, { node: 'n01' })[0] || {}).code;
  assert.equal(k('E1123 10:00:05.123456       1 main.go:132] error starting plugins: error getting plugins: unable to load config: unknown version: v2'), 'device_plugin_config');
  assert.equal(k('E1123 10:00:05.123456       1 main.go:132] error starting plugins: error getting plugins: unable to create plugins: failed to construct resource managers: error building device map: error building device map from config.resources: invalid MIG configuration: at least one device with migEnabled=true was not configured correctly: more than one MIG device type present on node'), 'device_plugin_config');
  assert.equal(k('E1123 10:00:05.123456       1 factory.go:112] Failed to initialize NVML: could not load NVML library.'), 'device_plugin_no_driver');
  assert.equal(k('I1123 10:00:05.123456       1 main.go:417] No devices found. Waiting indefinitely.'), 'device_plugin_no_devices');
  assert.equal(k("I1123 10:00:05.123456       1 server.go:200] Registered device plugin for 'nvidia.com/gpu' with Kubelet"), 'device_plugin_ok');
  assert.equal(k('ValueError: unable to load config: train.yaml'), undefined);
});

// samples every 10 minutes; `bad` nodes offer nothing from T0 on
function k8sFleet({ bad = ['n02', 'n07'], records = {}, until = Infinity, every = NODES } = {}) {
  const s = new MemStore();
  for (let t = T0 - 2 * H; t <= T0 + H; t += 600) {
    const list = { items: every.map(n => kNode(n, t >= T0 && t < until && bad.includes(n) ? { cap: 0 } : {})) };
    s.append('inventory', Live.k8sNodes(list, { t })); s.append('log', Live.k8sGpusNotOffered(list, { t }));
  }
  for (const [kind, rs] of Object.entries(records)) s.append(kind, rs);
  return s;
}
const PLUGIN_CHANGE = { t: T0 - 20 * H, kind: 'config', target: 'configmap/nvidia-device-plugin', summary: 'prepare MIG for the notebook pool', id: 'a1b2c3', by: 'platform' };

test('device plugin: a setting changed a day before, seen when the plugin restarted: nodes, change, and who is next', () => {
  const s = k8sFleet({ records: { change: [PLUGIN_CHANGE], queue: [{ t: T0 + 600, job: 'embed', pod: 'embed-1', since: T0 + 300, reason: 'Unschedulable' }] } });
  const [i] = groupIncidents(detectNodesOut(s, { from: T0 - 2 * H, to: T0 + H }));
  assert.deepEqual([i.symptom, i.nodes, i.from, i.what], ['device', ['n02', 'n07'], T0, 'no GPUs offered']);
  const d = diagnose(s, i), h = d.hypotheses[0];
  assert.equal(h.rule, 'device-plugin', rules(d)); assert.equal(h.targets.change.id, 'a1b2c3');
  assert.match(h.title, /2 GPU node\(s\) offer no GPUs to Kubernetes: after "prepare MIG for the notebook pool"/);
  const ev = h.evidence.map(e => e.what).join('\n');
  assert.match(ev, /n02, n07: Ready and schedulable, with 0 of 16 GPUs allocatable since 2026-11-23T10:00:00Z/); assert.match(ev, /10 other node\(s\) still offer theirs/); assert.match(ev, /1 pod\(s\) waiting/);
});

test('device plugin: without a reason it says so, a driver fault is not called a setting, and hardware faults win', () => {
  const i = { symptom: 'device', nodes: ['n02', 'n07'], from: T0, to: T0 + H };
  const bare = get(diagnose(k8sFleet(), i), 'device-plugin');
  assert.ok(bare.score < 0.5); assert.match(bare.against.join(), /nothing in the store says why/);
  const nvml = ['n02', 'n07'].flatMap(n => Logs.ncclLog(`${iso(T0 + 60)} E1123 10:01:00.000000       1 factory.go:112] Failed to initialize NVML: Driver Not Loaded`, { node: n }));
  const drv = get(diagnose(k8sFleet({ records: { log: nvml } }), i), 'device-plugin');
  assert.ok(drv.score < 0.5); assert.match(drv.title, /cannot reach the driver/);
  const xid = ['n02', 'n07'].flatMap(n => Logs.kernelLog(`${iso(T0 - 60)} ${n} kernel: NVRM: Xid (PCI:0000:3b:00): 79, GPU has fallen off the bus.`));
  const hw = diagnose(k8sFleet({ records: { log: xid, change: [PLUGIN_CHANGE] } }), i);
  assert.equal(hw.hypotheses[0].rule, 'hardware', rules(hw));
  // a change after they were lost is not why; neither is one to something else
  const late = get(diagnose(k8sFleet({ records: { change: [{ ...PLUGIN_CHANGE, t: T0 + 1800 }, { t: T0 - H, kind: 'deploy', target: 'serving/chat', summary: 'vLLM 0.11', id: 'x' }] } }), i), 'device-plugin');
  assert.equal(late.targets.change, undefined);
});

test('device plugin: a plugin that restarts is not an incident; one node for ten minutes is', () => {
  assert.deepEqual(detectNodesOut(k8sFleet({ bad: ['n02'], until: T0 + 600 }), { from: T0 - 2 * H, to: T0 + H }), []);
  assert.deepEqual(detectNodesOut(k8sFleet({ bad: ['n02'] }), { from: T0 - 2 * H, to: T0 + H }).map(i => i.nodes), [['n02']]);
  // over before the incident: not its cause
  assert.equal(get(diagnose(k8sFleet({ until: T0 + 600 }), { symptom: 'device', nodes: ['n02', 'n07'], from: T0 + 1800, to: T0 + H }), 'device-plugin'), undefined);
});

// ---------- health check ----------

test('health check: NHC and home-made reasons from scontrol, with the value and the limit; a person\'s reason is no check', () => {
  const c = Live.drainCheck;
  assert.deepEqual(c('healthcheck: ib rate 200 < 400'), { check: 'healthcheck', key: 'ib rate # < #', value: 200, limit: 400 });
  assert.deepEqual(c('NHC: check_hw_ib:  No IB port mlx5_0:1 is ACTIVE (LinkUp 400 Gb/sec).'), { check: 'check_hw_ib', key: 'No IB port mlx#_#:# is ACTIVE (LinkUp # Gb/sec).', limit: 400 });
  assert.deepEqual((({ check, value, limit }) => [check, value, limit])(c('NHC: check_hw_physmem:  Actual RAM size (1056000000 kB) less than minimum allowed (2097152000 kB).')), ['check_hw_physmem', 1056000000, 2097152000]);
  assert.deepEqual((({ value, limit }) => [value, limit])(c('NHC: check_hw_physmem_free:  Not enough RAM free (100 kB < 200 kB).')), [100, 200]);
  for (const r of ['replace GPU 3, ticket 8812', 'Kill task failed', 'maintenance 14:00', '']) assert.equal(c(r), null, r);
  const line = (n, st, r) => `NodeName=${n} Arch=x86_64 Gres=gpu:h100:8 OS=Linux 5.15.0-91-generic #101 State=${st} ThreadsPerCore=2${r ? ` Reason=${r}` : ''} Comment=rack 4`;
  const r = Live.slurmDrains([line('n01', 'IDLE+DRAIN', 'healthcheck: ib rate 200 < 400 [root@2026-11-23T10:05:00]'), line('n02', 'IDLE'), line('n03', 'DOWN+DRAIN', 'bad dimm [ops@2026-11-22T08:00:00]')].join('\n'), { t: T0 + H });
  assert.deepEqual(r.map(x => [x.node, x.t, x.check, x.by, x.severity]), [['n01', T0 + 300, 'healthcheck', 'root', 'info'], ['n03', T0 - 26 * H, undefined, 'ops', 'info']]);
  for (const x of r) assert.deepEqual(validate('log', x), []);
});

const CHECK_CHANGE = { t: T0 - 600, kind: 'config', target: 'site', summary: 'new fabric is 400 Gb/s', files: ['site/healthcheck.yaml'], id: 'd4e5f6', by: 'platform' };
const drain = (nodes, { value = () => 200, limit = 400, at = T0 } = {}) => nodes.flatMap((n, i) => Live.slurmDrains(`NodeName=${n} Gres=gpu:h100:8 State=IDLE+DRAIN Reason=healthcheck: ib rate ${value(i)} < ${limit} [root@${iso(at + i * 120).slice(0, 19)}]`, { t: at + H }));
const OUT = ['n01', 'n03', 'n05', 'n08', 'n10', 'n12'];

test('health check: a raised limit drained six nodes; five can return, and the one with an XID stays out', () => {
  const s = fleet().s;
  s.append('log', [...drain(OUT), ...Logs.kernelLog(`${iso(T0 - 4 * H)} n05 kernel: NVRM: Xid (PCI:0000:3b:00): 48, An uncorrectable double bit error (DBE) has been detected on GPU.`)]);
  s.append('change', [CHECK_CHANGE]);
  const [i] = detectNodesOut(s, { from: T0 - 2 * H, to: T0 + H });
  assert.deepEqual(i.nodes, OUT); assert.equal(i.from, T0);
  const d = diagnose(s, i), h = d.hypotheses[0];
  assert.equal(h.rule, 'health-check-limit', rules(d));
  assert.match(h.title, /healthcheck took 6 nodes out at a limit of 400, right after the check was changed; 5 of them show no fault/);
  assert.deepEqual([h.targets.nodes, h.targets.keepOut, h.targets.limit], [OUT.filter(n => n !== 'n05'), ['n05'], 400]);
  assert.match(h.evidence.map(e => e.what).join('\n'), /all 6 measured the same value, 200[\s\S]*n05 has a fault of its own \(xid48/);
  assert.match(h.verify[1], /Undo d4e5f6.*return the 5 good nodes\. Leave n05 out/);
});

test('health check: a switch that really dropped the rate, sick nodes, hand-made drains and returned nodes are not blamed on the limit', () => {
  const inc = nodes => ({ symptom: 'device', nodes, from: T0, to: T0 + H });
  const leaf = ['n05', 'n06', 'n07', 'n08'], sw = fleet().s; sw.append('log', drain(leaf));
  const d = diagnose(sw, inc(leaf));
  assert.equal(d.hypotheses[0].rule, 'shared-component', rules(d)); assert.match(get(d, 'health-check-limit').against.join(), /no change to the check is recorded.*leaf switch leaf-2/);
  const sick = fleet().s; sick.append('change', [CHECK_CHANGE]);
  sick.append('log', [...drain(OUT), ...OUT.slice(0, 4).flatMap(n => Logs.kernelLog(`${iso(T0 - 600)} ${n} kernel: NVRM: Xid (PCI:0000:3b:00): 79, GPU has fallen off the bus.`))]);
  assert.equal(get(diagnose(sick, inc(OUT)), 'health-check-limit'), undefined, 'most have a fault of their own');
  const hand = fleet().s; hand.append('log', OUT.flatMap(n => Live.slurmDrains(`NodeName=${n} Gres=gpu:h100:8 State=IDLE+DRAIN Reason=rack move [ops@${iso(T0).slice(0, 19)}]`)));
  assert.deepEqual(detectNodesOut(hand, { from: T0 - 2 * H, to: T0 + H }), [], 'planned work is not an incident');
  const back = fleet().s; back.append('change', [CHECK_CHANGE]); back.append('log', drain(OUT, { at: T0 - 90 * 60 }));
  back.append('inventory', OUT.map(n => ({ t: T0 - 600, node: n, vendor: 'nvidia', kind: 'gpu', state: 'IDLE', source: 'slurm' })));
  assert.equal(get(diagnose(back, inc(OUT)), 'health-check-limit'), undefined, 'returned before the incident');
});

// ---------- the agent, the CLI, the collector ----------

test('agent: cordons the node with the wrong fabric manager, and only tells the owner of a full quota', () => {
  const cfg = loadConfig(), ctx = { jobsOn: () => [], ns: () => 'default', pool: () => ({}) };
  const acts = (rule, targets) => plan({ id: 'i', incident: INC, confidence: 'high', hypotheses: [{ rule, title: 'x', evidence: [], targets }] }, 'mitigate', { cfg, acfg: AGENT_DEFAULTS, ctx }).map(a => `${a.kind} ${a.target}`);
  assert.deepEqual(acts('fabric-manager', { nodes: ['n03'] }), ['cordon-node node:n03']);
  assert.deepEqual(acts('quota-full', { owner: 'u1', id: '1042', jobs: ['j1'] }), ['notify-owner quota:1042']);
  // nodes are never put back, and no setting is undone, without a person
  for (const r of ['health-check-limit', 'device-plugin']) assert.deepEqual(acts(r, { nodes: ['n01'] }), []);
});

test('CLI: files in, `rca detect --diagnose` out, for nodes that left service', () => {
  const d = tmp(), run = (...a) => execFileSync(process.execPath, [cli, ...a, '--store', path.join(d, 's')], { encoding: 'utf8' }), w = (n, c) => { const f = path.join(d, n); fs.writeFileSync(f, c); return f; };
  run('data', 'import', 'slurm-nodes', w('nodes.txt', NODES.map(n => `NodeName=${n} Gres=gpu:h100:8 State=${OUT.includes(n) ? `IDLE+DRAIN Reason=healthcheck: ib rate 200 < 400 [root@2026-11-23T10:0${OUT.indexOf(n)}:00]` : 'IDLE'}`).join('\n')), '--t', String(T0 + H));
  run('data', 'import', 'changes', w('c.jsonl', JSON.stringify(CHECK_CHANGE)));
  const win = ['--from', iso(T0 - 2 * H), '--to', iso(T0 + H)];
  assert.match(run('rca', 'detect', ...win), /device:drained-by-healthcheck@2026-11-23T10:00:00Z\s+6 node\(s\) out \(drained by healthcheck\): n01, n03/);
  assert.match(run('rca', 'detect', ...win, '--diagnose'), /1\. healthcheck took 6 nodes out at a limit of 400/);
  assert.match(run('incidents', 'open', ...win), /1 incident\(s\) detected, 1 new/);
  run('data', 'import', 'lfs-quota', w('q.txt', LFS(2000000, 2000000)), '--owner', 'u1', '--t', String(T0));
  run('data', 'import', 'auto', w('k.json', JSON.stringify({ kind: 'List', items: [kNode('k1', { cap: 0 }), kNode('k2')] })), '--t', String(T0));
  const s = new DataStore(path.join(d, 's'));
  assert.equal(s.query('quota')[0].owner, 'u1');
  assert.deepEqual(s.query('log', { where: l => l.code === 'gpus_not_offered' }).map(l => l.node), ['k1']);
});

test('collect.sh: the fabric manager\'s log, files used, a Lustre quota and the device plugin\'s log reach the store', { timeout: 120000 }, () => {
  const d = tmp(), bin = path.join(d, 'bin'), sh = (n, body) => fs.writeFileSync(path.join(bin, n), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  fs.mkdirSync(bin); fs.mkdirSync(path.join(d, 'sys')); fs.writeFileSync(path.join(d, 'fm.log'), FM('gpu-a1', T0)); fs.writeFileSync(path.join(d, 'q.txt'), LFS(2000000, 2000000));
  sh('journalctl', `case "$*" in *nvidia-fabricmanager*) cat ${d}/fm.log;; *) echo '-- No entries --';; esac`);
  sh('nv-fabricmanager', 'exit 0');
  sh('lfs', `[ "$*" = "quota -p 1042 /scratch" ] && cat ${d}/q.txt`);
  sh('df', `printf '%s\\n' 'Filesystem Type Inodes IUsed 1B-blocks Used Mounted on' '/dev/sda1 ext4 1000 990 1000000 400000 /'`);
  sh('kubectl', `case "$*" in *"-l app=nvidia-device-plugin-daemonset"*) echo 'gpu-operator nvidia-device-plugin-daemonset-x1 gpu-a7';; *"logs -n gpu-operator nvidia-device-plugin-daemonset-x1"*) echo '2026-11-23T10:00:05.1Z I1123 10:00:05.123456       1 main.go:417] No devices found. Waiting indefinitely.';; *) exit 1;; esac`);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FLEETOPS_SYSFS: path.join(d, 'sys'), FLEETOPS_MOUNTSTATS: '/dev/null' };
  const c = spawnSync('bash', [path.join(here, '..', 'tools', 'collect.sh'), '--node', 'gpu-a1', '--no-gpu', '--k8s', '--lfs-quota', '1042:/scratch:u1', '--lfs-quota', '7;rm:/x', '--out', path.join(d, 'b')], { env, cwd: d, encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr); assert.match(c.stderr, /skipped --lfs-quota 7;rm/);
  const r = JSON.parse(execFileSync(process.execPath, [cli, 'data', 'import', 'bundle', path.join(d, 'b.tar.gz'), '--store', path.join(d, 's'), '--json'], { encoding: 'utf8' })).bundle;
  assert.ok(r.files.every(f => !f.error), JSON.stringify(r.files));
  const s = new DataStore(path.join(d, 's'));
  assert.deepEqual(s.query('log').map(l => `${l.node} ${l.code}`).sort(), ['gpu-a1 fabric_manager_failed', 'gpu-a1 fabric_manager_mismatch', 'gpu-a7 device_plugin_no_devices']);
  assert.deepEqual(s.query('quota').map(q => `${q.scope} ${q.fs} ${q.owner || q.node} ${q.filesUsed}`).sort(), ['filesystem / gpu-a1 990', 'project /scratch u1 2000000']);
});
