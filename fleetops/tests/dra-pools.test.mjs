// fleetops dra-pools: ResourcePoolStatusRequest results (KEP-5677) read across drivers, against the store's inventory.
// The fixture follows the KEP's API (resource.k8s.io/v1alpha3: spec driver/poolName/limit; status poolCount, pools[]
// with totalDevices, allocatedDevices, availableDevices, unavailableDevices, validationError, partitionSummary,
// shareableSummary; conditions Complete/Failed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { poolObjects, readRequest, poolStatus, inventoryByNode, requestManifests, vendorOf, API_VERSION, KIND, MAX_LIMIT } from '../src/dra-pools.mjs';
import { draPoolsFlagError } from '../tools/cmd/dra-pools.mjs';
import { openStore } from '../src/store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), FIX = path.join(here, 'fixtures', 'dra-pools.json'), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const AT = Date.parse('2026-12-27T12:00:00Z') / 1000;
const objs = () => poolObjects(fs.readFileSync(FIX, 'utf8'), FIX);
const run = (...a) => spawnSync(process.execPath, [CLI, 'dra-pools', ...a], { encoding: 'utf8' });
const ids = r => r.findings.map(f => `${f.severity}:${f.id}:${f.subject}`);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fo-drapools-'));

async function seed(nodes) {
  const s = await openStore(path.join(tmp(), 's'));
  s.append('inventory', nodes.map(([node, vendor, n, t = AT - 3600]) => ({ t, node, vendor, kind: 'gpu', sku: 'X', devices: n,
    gpus: Array.from({ length: n }, (_, i) => ({ gpu: String(i) })), source: vendor === 'amd' ? 'amd-smi' : 'nvidia-smi' })));
  return s;
}

test('reads a List of requests and the drivers of ResourceSlices beside them; JSON lines too; refuses junk', () => {
  const o = objs();
  assert.equal(o.requests.length, 5); assert.deepEqual(o.sliceDrivers, []);
  const lines = [{ kind: KIND, metadata: { name: 'a' }, spec: { driver: 'gpu.nvidia.com' } }, { kind: 'ResourceSlice', spec: { driver: 'gpu.amd.com', pool: { name: 'n' } } }].map(x => JSON.stringify(x)).join('\n');
  const l = poolObjects(lines, 'l.json');
  assert.equal(l.requests.length, 1); assert.deepEqual(l.sliceDrivers, ['gpu.amd.com']);
  assert.throws(() => poolObjects('', 'e.json'), /empty/);
  assert.throws(() => poolObjects('kind: x\n', 'y.yaml'), /not JSON/);
});

test('readRequest: state from conditions, limit default 100, pools as numbers', () => {
  const [old, nv, amd, intel, ex] = objs().requests.map(readRequest);
  assert.equal(nv.state, 'complete'); assert.equal(nv.limit, 100); assert.equal(nv.pools.length, 4); assert.equal(nv.created, Date.parse('2026-12-27T11:55:00Z') / 1000);
  assert.deepEqual(nv.pools[0], { driver: 'gpu.nvidia.com', pool: 'node-a', node: 'node-a', generation: 3, slices: 1, total: 8, allocated: 6, available: 1, unavailable: 1, validationError: null,
    partitions: [{ attribute: 'type', type: 'gpu', total: 8, allocatable: 1 }], shareable: null });
  assert.equal(amd.limit, 2); assert.equal(amd.poolCount, 3);
  assert.equal(intel.state, 'failed'); assert.equal(intel.reason, 'CalculationFailed'); assert.match(intel.message, /no ResourceSlices/);
  assert.equal(ex.state, 'pending'); assert.equal(ex.reason, 'PoolsNotReady');
  assert.equal(old.name, 'old-nvidia');
  // a condition with status False does not count
  assert.equal(readRequest({ kind: KIND, metadata: { name: 'x' }, spec: { driver: 'd' }, status: { conditions: [{ type: 'Complete', status: 'False' }] } }).state, 'pending');
});

test('without a store: control-plane findings worst first, totals per driver, the older request superseded', () => {
  const r = poolStatus(objs(), { at: AT });
  assert.equal(r.kind, 'fleetops.dra-pools'); assert.equal(r.verdict, 'action-needed'); assert.equal(r.at, AT);
  assert.deepEqual(ids(r), [
    'high:devices-unavailable:gpu.nvidia.com/node-e', 'high:pool-incomplete:gpu.nvidia.com/node-c', 'high:request-failed:pools-intel',
    'warning:devices-unavailable:gpu.nvidia.com/node-a', 'warning:truncated:pools-amd', 'note:request-pending:pools-example']);
  assert.deepEqual(r.counts, { critical: 0, high: 3, warning: 2, note: 1 });
  assert.deepEqual(r.superseded, ['old-nvidia']);
  assert.equal(r.checks.inventory, 'not checked');
  const nv = r.drivers.find(d => d.driver === 'gpu.nvidia.com');
  assert.deepEqual({ ...nv, partitions: undefined }, { driver: 'gpu.nvidia.com', vendor: 'nvidia', pools: 4, nodes: 4, total: 21, allocated: 8, available: 10, unavailable: 3, incomplete: 1, partitions: undefined, shareable: null });
  assert.deepEqual(nv.partitions, [{ attribute: 'type', type: 'gpu', total: 8, allocatable: 1 }]);
  const amd = r.drivers.find(d => d.driver === 'gpu.amd.com');
  assert.deepEqual(amd.shareable, { fullyAvailable: 3, partiallyAvailable: 1 });
  assert.match(r.findings.find(f => f.id === 'truncated').action, /spec\.limit 3/);
  assert.equal(r.requests.find(q => q.name === 'pools-nvidia').pools, 4, 'requests carry a pool count, not the pools again');
});

test('a request past --max-age is a stale snapshot; a truncation past 1000 pools says to split by pool name', () => {
  const r = poolStatus(objs(), { at: AT + 2 * 3600 });
  const stale = r.findings.filter(f => f.id === 'stale-snapshot').map(f => f.subject).sort();
  assert.deepEqual(stale, ['pools-amd', 'pools-example', 'pools-intel', 'pools-nvidia']);
  assert.equal(poolStatus(objs(), { at: AT + 2 * 3600, maxAgeS: 3 * 3600 }).findings.filter(f => f.id === 'stale-snapshot').length, 0);
  const big = { requests: [{ kind: KIND, metadata: { name: 'big', creationTimestamp: '2026-12-27T11:59:00Z' }, spec: { driver: 'gpu.nvidia.com', limit: 1000 },
    status: { poolCount: 1500, pools: [], conditions: [{ type: 'Complete', status: 'True', reason: 'CalculationComplete' }] } }] };
  assert.match(poolStatus(big, { at: AT }).findings.find(f => f.id === 'truncated').action, /spec\.limit 1000 \(the maximum; split by spec\.poolName/);
});

test('no request is an error; a request with no driver is a warning; at defaults to the newest request', () => {
  assert.throws(() => poolStatus({ requests: [] }), /no ResourcePoolStatusRequest/);
  const r = poolStatus({ requests: [{ kind: KIND, metadata: { name: 'nod', creationTimestamp: '2026-12-27T10:00:00Z' }, spec: {} }] });
  assert.equal(r.at, Date.parse('2026-12-27T10:00:00Z') / 1000);
  assert.deepEqual(ids(r), ['warning:request-invalid:nod', 'note:request-pending:nod']);
  assert.equal(r.verdict, 'warnings');
});

test('a clean cluster is ok', () => {
  const r = poolStatus({ requests: [{ kind: KIND, metadata: { name: 'ok', creationTimestamp: '2026-12-27T11:59:00Z' }, spec: { driver: 'gpu.nvidia.com' },
    status: { poolCount: 1, pools: [{ driver: 'gpu.nvidia.com', poolName: 'n1', nodeName: 'n1', totalDevices: 8, allocatedDevices: 2, availableDevices: 6, unavailableDevices: 0 }], conditions: [{ type: 'Complete', status: 'True' }] } }] }, { at: AT });
  assert.equal(r.verdict, 'ok'); assert.deepEqual(r.findings, []);
});

test('with a store: GPUs a node has that its pools do not publish, and nodes in no pool of a fully listed driver', async () => {
  const s = await seed([['node-a', 'nvidia', 8], ['node-b', 'nvidia', 8], ['node-c', 'nvidia', 8], ['node-d', 'nvidia', 4], ['node-m1', 'amd', 8], ['node-x', 'amd', 8]]);
  const r = poolStatus(objs(), { at: AT, inventory: s });
  assert.equal(r.checks.inventory, 'checked'); assert.equal(r.checks.nodesInInventory, 6);
  const miss = r.findings.filter(f => f.id === 'devices-missing');
  assert.deepEqual(miss.map(f => f.subject), ['node-b'], 'node-c is incomplete already: not counted twice; node-a publishes all 8');
  assert.equal(miss[0].severity, 'high'); assert.equal(miss[0].gpus, 8); assert.equal(miss[0].published, 7); assert.match(miss[0].message, /nvidia-smi\) sees 8 nvidia GPU\(s\), its DRA pools publish 7/);
  const un = r.findings.find(f => f.id === 'node-without-pool');
  assert.equal(un.severity, 'note'); assert.equal(un.subject, 'node-d', 'node-x: the AMD list is truncated, so its absence proves nothing');
  assert.deepEqual(r.checks.missing.map(m => m.node), ['node-b']);
});

test('the inventory: newest record per node, GPUs from the list or the count, non-GPU kinds skipped; a broken store is empty', async () => {
  const s = await seed([['n1', 'nvidia', 4, AT - 7200], ['n1', 'nvidia', 8, AT - 3600]]);
  s.append('inventory', [{ t: AT, node: 'n2', vendor: 'AMD', kind: 'gpu', devices: 2 }, { t: AT, node: 'n3', vendor: 'x', kind: 'nic', devices: 4 }, { t: AT, node: 'n4', vendor: 'nvidia', kind: 'gpu', devices: 0 }]);
  const inv = inventoryByNode(s);
  assert.deepEqual([...inv.keys()].sort(), ['n1', 'n2']);
  assert.equal(inv.get('n1').gpus, 8); assert.equal(inv.get('n2').vendor, 'amd'); assert.equal(inv.get('n2').gpus, 2);
  assert.equal(inventoryByNode({ query() { throw new Error('no such kind'); } }).size, 0);
});

test('vendorOf matches driver names, not lookalikes', () => {
  assert.equal(vendorOf('gpu.nvidia.com'), 'nvidia'); assert.equal(vendorOf('compute-domain.nvidia.com'), 'nvidia'); assert.equal(vendorOf('gpu.amd.com'), 'amd');
  assert.equal(vendorOf('tpu.google.com'), 'google'); assert.equal(vendorOf('gpu.intel.com'), 'intel');
  assert.equal(vendorOf('notnvidia.com'), null); assert.equal(vendorOf('dra.example.com'), null); assert.equal(vendorOf(null), null);
});

test('requestManifests: one request per driver at the maximum limit, with the wait commands; none is an error', () => {
  const y = requestManifests(['gpu.nvidia.com', 'gpu.amd.com', 'gpu.nvidia.com', null]);
  assert.equal((y.match(/^kind: ResourcePoolStatusRequest$/gm) || []).length, 2);
  assert.match(y, new RegExp(`^apiVersion: ${API_VERSION.replace('.', '\\.')}$`, 'm'));
  assert.match(y, /name: aiinfra-pools-gpu-amd-com\n/); assert.match(y, /driver: "gpu\.nvidia\.com"\n {2}limit: 1000/);
  assert.match(y, /kubectl wait --for=condition=Complete resourcepoolstatusrequest\/aiinfra-pools-gpu-nvidia-com --timeout=30s/);
  assert.match(y, /DRAResourcePoolStatus/);
  assert.equal(MAX_LIMIT, 1000);
  assert.throws(() => requestManifests([]), /no driver/);
});

test('flags: each one it cannot use is a usage error naming it', () => {
  assert.equal(draPoolsFlagError({}), null);
  assert.equal(draPoolsFlagError({ at: '2026-12-27T12:00:00Z', 'max-age': '2h', driver: 'gpu.nvidia.com', emit: 'x.yaml' }), null);
  assert.match(draPoolsFlagError({ at: 'yesterday' }), /--at takes a time/);
  assert.match(draPoolsFlagError({ at: true }), /no value/);
  assert.match(draPoolsFlagError({ 'max-age': '2hours' }), /--max-age takes a duration/);
  assert.match(draPoolsFlagError({ 'max-age': '0' }), /--max-age/);
  assert.match(draPoolsFlagError({ emit: true }), /--emit takes the file/);
  assert.match(draPoolsFlagError({ driver: ' , ' }), /--driver takes/);
});

test('CLI: text, --json, --fail, --store, --emit, usage errors', async () => {
  const t = run(FIX, '--at', '2026-12-27T12:00:00Z');
  assert.equal(t.status, 0, t.stderr); assert.match(t.stdout, /action-needed \(3 high, 2 warning, 1 note\) from 4 request/); assert.match(t.stdout, /inventory: not checked/);
  const j = run(FIX, '--at', '2026-12-27T12:00:00Z', '--json', '--fail');
  assert.equal(j.status, 3); const r = JSON.parse(j.stdout).draPools; assert.equal(r.kind, 'fleetops.dra-pools'); assert.equal(r.counts.high, 3);
  const dir = tmp(), s = await seed([['node-b', 'nvidia', 8]]);
  const st = run(FIX, '--at', '2026-12-27T12:00:00Z', '--store', s.dir, '--json');
  assert.equal(st.status, 0, st.stderr); const sr = JSON.parse(st.stdout).draPools;
  assert.equal(sr.checks.inventory, 'checked'); assert.deepEqual(sr.checks.missing.map(m => m.node), ['node-b']);
  const out = path.join(dir, 'req.yaml');
  const e = run('--emit', out, '--driver', 'gpu.nvidia.com,gpu.amd.com');
  assert.equal(e.status, 0, e.stderr); assert.match(e.stdout, /written to .*req\.yaml\. Nothing was applied/);
  assert.equal((fs.readFileSync(out, 'utf8').match(/^kind: ResourcePoolStatusRequest$/gm) || []).length, 2);
  const both = run(FIX, '--emit', out, '--at', '2026-12-27T12:00:00Z');
  assert.match(both.stdout, /manifests written to/); assert.match(fs.readFileSync(out, 'utf8'), /gpu\.intel\.com/, 'drivers of the requests given');
  for (const [args, re] of [[[FIX, '--max-age', 'soon'], /--max-age/], [[FIX, '--at', 'never'], /--at/], [[], /fleetops dra-pools FILE/], [[path.join(dir, 'nope.json')], /no such file/]]) {
    const u = run(...args);
    assert.ok(u.status === 2 || u.status === 1, args.join(' ')); assert.match(u.stderr, re, args.join(' '));
  }
  assert.equal(run(FIX, '--max-age', 'soon').status, 2);
  assert.equal(run(path.join(dir, 'nope.json')).status, 1);
  const uj = run(FIX, '--at', 'never', '--json');
  assert.equal(uj.status, 2); assert.match(JSON.parse(uj.stdout).error, /--at/);
  assert.equal(run('--store', path.join(dir, 'missing'), FIX).status, 1);
});
