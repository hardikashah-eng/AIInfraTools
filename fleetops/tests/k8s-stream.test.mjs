// Following a cluster: pods from waiting to running to ended, folded into one record on read in every store; the
// list-then-watch client (pages, bookmarks, 410, denied); what a hub does with a batch; and an outage of either side.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../src/store.mjs';
import { MemStore } from '../src/memstore.mjs';
import { duckdbAvailable } from '../src/parquet-store.mjs';
import { k8sPods } from '../src/adapters/live.mjs';
import { latest, podKey } from '../src/lifecycle.mjs';
import { PodTracker } from '../src/k8s-pods.mjs';
import { K8sApplier, checkBatch } from '../src/k8s-apply.mjs';
import { followCluster, hubSink } from '../src/k8s-stream.mjs';

const T0 = Date.parse('2026-12-28T10:00:00Z') / 1000, iso = t => new Date(t * 1000).toISOString();
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fo-k8ss-'));
const ID = 'aaaaaaaaaaaaaaaa', ID2 = 'bbbbbbbbbbbbbbbb';
let seq = 0;
function pod(name, { gpus = 2, res = 'nvidia.com/gpu', node, start, phase = 'Pending', unsched, finished, exit = 0, created = T0, uid = `u-${name}`, labels = { app: name }, rv = ++seq } = {}) {
  return { metadata: { name, namespace: 'ml', uid, labels, creationTimestamp: iso(created), resourceVersion: String(rv) },
    spec: { nodeName: node, containers: [{ name: 'c', resources: gpus ? { limits: { [res]: String(gpus) } } : {} }] },
    status: { phase, startTime: start && iso(start), conditions: node ? [{ type: 'PodScheduled', status: 'True', lastTransitionTime: iso(start - 5) }] : unsched ? [{ type: 'PodScheduled', status: 'False', reason: unsched, message: '0/4 nodes are available: 4 Insufficient nvidia.com/gpu.', lastTransitionTime: iso(created) }] : [],
      containerStatuses: finished ? [{ name: 'c', state: { terminated: { exitCode: exit, finishedAt: iso(finished), reason: exit ? 'Error' : 'Completed' } } }] : [] } };
}
const running = (n, o = {}) => pod(n, { node: 'n1', start: T0 + 60, phase: 'Running', ...o });

test('a pod waits, runs and ends: one queue record and one placement, each opened then closed', () => {
  const k = new PodTracker();
  assert.deepEqual(k.upsert(pod('a'), T0), { placement: [], queue: [] }, 'nothing said yet by the scheduler');
  const w = k.upsert(pod('a', { unsched: 'Unschedulable' }), T0 + 1).queue;
  assert.equal(w.length, 1); assert.equal(w[0].reason, 'Unschedulable'); assert.equal(w[0].gpuCount, 2); assert.equal(w[0].end, undefined);
  assert.equal(k.upsert(pod('a', { unsched: 'Unschedulable' }), T0 + 2).queue.length, 0, 'the same reason again is not news');
  const r = k.upsert(running('a'), T0 + 61);
  assert.deepEqual([r.queue[0].outcome, r.queue[0].end], ['scheduled', T0 + 55]);
  assert.deepEqual([r.placement[0].start, r.placement[0].queueS, r.placement[0].end], [T0 + 60, 55, undefined]);
  assert.equal(k.upsert(running('a'), T0 + 90).placement.length, 0, 'a heartbeat is not news');
  const d = k.upsert(running('a', { phase: 'Failed', finished: T0 + 600, exit: 137 }), T0 + 603).placement;
  assert.deepEqual([d[0].end, d[0].podPhase, d[0].exitCode, d[0].reason, d[0].endApprox], [T0 + 600, 'Failed', 137, 'Error', undefined]);
  assert.equal(k.remove(running('a'), T0 + 700).placement.length, 0, 'already closed');
});

test('deleted while running ends then; gone between two lists ends at the second, marked; a finished pod first seen finished is one closed record', () => {
  const k = new PodTracker(); k.upsert(running('a'), T0 + 60); k.upsert(running('b'), T0 + 60);
  const d = k.remove(running('a'), T0 + 300).placement[0];
  assert.deepEqual([d.end, d.podPhase, d.endApprox], [T0 + 300, 'Deleted', undefined]);
  k.startList(); const g = k.endList(T0 + 400).placement;
  assert.deepEqual([g.length, g[0].pod, g[0].end, g[0].endApprox], [1, 'b', T0 + 400, true]);
  const c = k.upsert(running('c', { phase: 'Succeeded', finished: T0 + 90 }), T0 + 500).placement;
  assert.deepEqual([c.length, c[0].end], [1, T0 + 90]);
  assert.equal(k.upsert(pod('cpu', { gpus: 0, node: 'n1', start: T0 }), T0).placement.length, 0);
  assert.deepEqual(k.open(), { placement: [], queue: [] });
});

test('MIG slices are seen, as partitions and not as whole GPUs, also from a kubectl file', () => {
  const p = running('m', { res: 'nvidia.com/mig-1g.10gb', gpus: 3 }), r = new PodTracker().upsert(p, T0).placement[0], f = k8sPods({ items: [p] })[0];
  for (const x of [r, f]) assert.deepEqual([x.gpuCount, x.partitions, x.profile], [0, 3, '1g.10gb']);
});

const stores = [['jsonl', () => openStore(tmp())], ['memory', async () => new MemStore()], ...(duckdbAvailable() ? [['parquet', () => openStore(tmp(), { backend: 'parquet' })]] : [])];
for (const [name, make] of stores) test(`${name}: start and end are read as one record, limits count folded records, other sources are left alone`, async () => {
  const s = await make(), a = { t: T0, start: T0, job: 'a', pod: 'a', namespace: 'ml', source: 'kubernetes' };
  s.append('placement', [a, { ...a, pod: 'b' }, { t: T0, job: 'x', source: 'philly' }, { t: T0, job: 'x', source: 'philly', start: 1 }]);
  s.append('placement', [{ ...a, end: T0 + 50 }]);
  s.append('placement', [{ ...a, end: T0 + 99, endApprox: true }]);
  const all = s.query('placement', {});
  assert.equal(all.length, 4); assert.equal(all.find(r => r.pod === 'a').end, T0 + 50, 'an end that was seen beats one worked out');
  assert.deepEqual(s.query('placement', { where: r => r.pod && r.end == null }).map(r => r.pod), ['b'], 'a filter sees the folded record');
  assert.equal(s.query('placement', { limit: 3 }).length, 3);
  if (s.readDay) assert.equal(s.readDay('placement', iso(T0).slice(0, 10)).length, 6, 'a migration still reads every line');
  if (s.close) s.close();
});

test('latest(): the same pod name at another site, or started again, is another record', () => {
  const a = { t: T0, pod: 'a', source: 'kubernetes' };
  assert.equal(latest([a, { ...a, site: 's2' }, { ...a, t: T0 + 1 }]).length, 3);
});

const batch = (records, open, clusterId = ID) => ({ version: 1, clusterId, records, ...(open ? { open } : {}) });
const place = (n, t = T0) => ({ t, start: t, job: n, pod: n, namespace: 'ml', node: 'n1', gpuCount: 1, source: 'kubernetes' });
const openAt = (at, recs) => ({ at, sources: ['kubernetes'], placement: recs.map(podKey), queue: [] });

test('the hub: stamps the site, closes what ended unseen, only for that site and cluster, and asks for what it lacks', async () => {
  const dir = tmp(), s = await openStore(dir), h = new K8sApplier(s);
  assert.equal(h.apply(batch({ placement: [place('a'), place('b')] }), { site: 'east' }).written.placement, 2);
  assert.equal(h.apply(batch({ placement: [place('a')] }), { site: 'east' }).written.placement || 0, 0, 'sent twice, held once');
  h.apply(batch({ placement: [place('z')] }, undefined, ID2), { site: 'east' });
  h.apply(batch({ placement: [place('w')] }), { site: 'west' });
  // the hub restarts: what is open comes back from the store
  const h2 = new K8sApplier(await openStore(dir)), r = h2.apply(batch({}, openAt(T0 + 500, [place('a'), place('new')])), { site: 'east' });
  assert.equal(r.closed, 1); assert.deepEqual(r.unknown, [podKey(place('new'))]);
  const by = Object.fromEntries((await openStore(dir)).query('placement', {}).map(x => [`${x.site}/${x.pod}`, x]));
  assert.deepEqual([by['east/b'].end, by['east/b'].endApprox], [T0 + 500, true]);
  for (const k of ['east/a', 'east/z', 'west/w']) assert.equal(by[k].end, undefined, k);
  // DRA could not be read this round: its placements stay open
  h2.apply(batch({ placement: [{ ...place('d'), source: 'dra', claim: 'c' }] }), { site: 'east' });
  assert.equal(h2.apply(batch({}, openAt(T0 + 600, [place('a')])), { site: 'east' }).closed, 0);
});

test('batches that are not ours are refused with the reason; secrets in event messages are masked; a driver change is a change', () => {
  assert.equal(checkBatch(batch({ placement: [place('a')] })), null);
  for (const [b, re] of [[null, /version/], [{ version: 1, records: {} }, /clusterId/], [batch({ incident: [] }), /records.incident/], [batch({ log: {} }), /array/], [batch({ placement: [{ ...place('a'), source: 'philly' }] }), /source/], [batch({}, { at: 'x' }), /open/]]) assert.match(checkBatch(b), re);
  const s = new MemStore(), h = new K8sApplier(s), inv = (t, driver) => ({ t, node: 'n1', devices: 8, versions: { driver }, source: 'kubernetes' });
  h.apply(batch({ inventory: [inv(T0, '570.1')], log: [{ t: T0, node: 'n1', code: 'mount_failed', class: 'storage', severity: 'hard', msg: 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456', source: 'kubernetes-events' }] }), { site: 'east' });
  h.apply(batch({ inventory: [inv(T0 + 60, '580.2')] }), { site: 'east' });
  assert.ok(!JSON.stringify(s.query('log', {})).includes('abcdefghijklmnopqrstuvwxyz'));
  assert.deepEqual(s.query('change', {}).map(c => [c.site, c.from, c.to]), [['east', '570.1', '580.2']]);
});

// a client over a scripted cluster: lists from `state`, watches that deliver what push() sends
function fakeClient(state) {
  const watchers = new Set(), calls = { list: {}, watch: 0 };
  return { calls, push(type, object) { for (const w of watchers) if (w.p === '/api/v1/pods') w.on(type, object); }, end(err) { for (const w of [...watchers]) w.end(err); },
    async list(p, onPage) { calls.list[p] = (calls.list[p] || 0) + 1; const v = state[p]; if (typeof v === 'number' || v === undefined) throw Object.assign(new Error(`GET ${p}: HTTP ${v || 404}`), { code: v || 404 }); for (const x of v()) onPage([x]); return '1'; },
    watch(p, rv, on, { signal }) { calls.watch++; return new Promise((res, rej) => { const w = { p, on, end: e => { watchers.delete(w); if (e) rej(e); else res(); } }; watchers.add(w); signal.addEventListener('abort', () => w.end(new Error('aborted'))); }); } };
}
const until = async (f, ms = 5000) => { for (const t0 = Date.now(); Date.now() - t0 < ms;) { if (await f()) return; await new Promise(r => setTimeout(r, 10)); } assert.fail(`not within ${ms} ms: ${f}`); };
const FAST = { flushMs: 10, retryMs: 5, deniedMs: 50, everyS: 3600 };

test('followCluster: list, then events as they come; a watch that is too old lists again and closes what went meanwhile', async () => {
  let pods = [running('a'), running('b')];
  const st = { '/api/v1/pods': () => pods, '/api/v1/events': 403, '/api/v1/nodes': () => [] }, c = fakeClient(st), s = new MemStore(), h = new K8sApplier(s), logs = [];
  const w = followCluster({ client: c, clusterId: ID, sink: { send: async b => h.apply(b, { site: 'east' }) }, log: l => logs.push(l), now: () => T0 + 1000, ...FAST });
  const at = n => s.query('placement', {}).find(r => r.pod === n);
  try {
    await until(() => at('a') && at('b') && c.calls.watch);
    c.push('MODIFIED', running('a', { phase: 'Succeeded', finished: T0 + 700 }));
    await until(() => at('a').end === T0 + 700);
    pods = [running('c')]; c.end(Object.assign(new Error('gone'), { code: 410 }));
    await until(() => at('c') && at('b').end);
    assert.equal(at('b').endApprox, true); assert.equal(at('c').end, undefined);
    assert.equal(logs.filter(l => /events not readable \(HTTP 403\)/.test(l)).length, 1, 'said once, not every retry');
  } finally { await w.stop(); }
});

test('a hub that is down: the same batch is tried again, in order; one that lost its records asks for the open ones', async () => {
  const pods = [running('a')], c = fakeClient({ '/api/v1/pods': () => pods, '/api/v1/events': () => [], '/api/v1/nodes': () => [] }), logs = [];
  let h = new K8sApplier(new MemStore()), mode = 'down', n = 0;
  const { gunzipSync } = await import('node:zlib');
  const fetchImpl = async (u, o) => {
    n++; assert.equal(u, 'https://hub/v1/k8s'); assert.equal(o.headers['x-fleetops-site'], 'east'); assert.equal(o.headers.authorization, 'Bearer t');
    if (mode === 'down') throw new Error('connection refused');
    const b = JSON.parse(gunzipSync(o.body)); assert.equal(checkBatch(b), null);
    return new Response(JSON.stringify(h.apply(b, { site: 'east' })));
  };
  const w = followCluster({ client: c, clusterId: ID, sink: hubSink({ url: 'https://hub/', site: 'east', token: () => 't', log: l => logs.push(l), retryMs: 2, fetchImpl }), log: l => logs.push(l), now: () => T0 + 1000, ...FAST, everyS: 0.1 });
  const at = x => h.store.query('placement', {}).find(r => r.pod === x);
  try {
    await until(() => n > 3); c.push('MODIFIED', running('a', { phase: 'Failed', finished: T0 + 500 })); c.push('ADDED', running('b'));
    mode = 'up'; await until(() => at('a') && at('a').end && at('b'));
    assert.equal(at('a').end, T0 + 500); assert.equal(logs.filter(l => /connection refused; retrying/.test(l)).length, 1);
    h = new K8sApplier(new MemStore());   // the hub comes back with an empty store
    await until(() => at('b')); assert.equal(at('b').end, undefined);
  } finally { await w.stop(); }
});

test('an outage longer than the buffer: oldest dropped and said, and the pods still come out right', async () => {
  const pods = Array.from({ length: 50 }, (_, i) => running(`p${i}`)), c = fakeClient({ '/api/v1/pods': () => pods, '/api/v1/events': () => [], '/api/v1/nodes': () => [] }), logs = [], h = new K8sApplier(new MemStore());
  let gate, open = new Promise(r => { gate = r; });
  const w = followCluster({ client: c, clusterId: ID, sink: { send: async b => { await open; return h.apply(b); } }, log: l => logs.push(l), now: () => T0 + 1000, ...FAST, everyS: 0.1, maxQueue: 20 });
  try {
    await until(() => logs.some(l => /records dropped/.test(l))); gate();
    await until(() => h.store.query('placement', {}).length === 50);
    assert.ok(h.store.query('placement', {}).every(r => r.end == null));
  } finally { await w.stop(); }
});
