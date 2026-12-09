// Kubernetes into the store from inside the cluster (serve --watch-k8s, pull k8s): nodes, pods, events and DRA objects
// read with the service account, through the same import sources a file would use; re-reads add nothing; an API the
// service account may not read, or a cluster without DRA, is reported rather than fatal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as K8s from '../src/k8s-watch.mjs';
import { openStore } from '../src/store.mjs';
import { importSource } from '../tools/cmd/data.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), FIX = path.join(here, 'fixtures');
const CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const json = f => JSON.parse(fs.readFileSync(path.join(FIX, f), 'utf8'));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fo-k8sw-'));

// the DRA fixture in v1beta1's shape (Kubernetes 1.32): device attributes and capacity under `basic`
const draV1beta1 = () => {
  const l = json('dra.json');
  for (const s of l.items.filter(x => x.kind === 'ResourceSlice')) s.spec.devices = s.spec.devices.map(d => ({ name: d.name, basic: { attributes: d.attributes, capacity: d.capacity } }));
  return l;
};
const list = (l, kind) => ({ kind: `${kind}List`, items: l.items.filter(x => x.kind === kind).map(({ kind: _k, ...x }) => x) });

// a fake API server: path → body, or a status number (403 no RBAC, 404 no such API)
function fakeApi(routes) {
  const calls = [];
  const get = async p => { calls.push(p); const r = routes[p]; if (r === undefined || r === 404 || r === 403) return null; if (typeof r === 'number') throw new Error(`GET ${p}: HTTP ${r}`); return structuredClone(r); };
  return { get, calls };
}
function cluster({ dra = 'v1beta1', events = json('signals/k8s_events.json') } = {}) {
  const r = { '/api/v1/nodes': json('k8s_nodes.json'), '/api/v1/pods': json('k8s_pods.json'), '/api/v1/events': events };
  if (dra) { const d = dra === 'v1' ? json('dra.json') : draV1beta1(); for (const [res, kind] of [['resourceslices', 'ResourceSlice'], ['resourceclaims', 'ResourceClaim'], ['deviceclasses', 'DeviceClass']]) r[`/apis/resource.k8s.io/${dra}/${res}`] = list(d, kind); }
  return r;
}

test('one snapshot: nodes, pods, events and DRA (found at v1beta1 after v1 and v1beta2 answer 404) land as their kinds', async () => {
  const api = fakeApi(cluster()), store = await openStore(tmp());
  const snap = await K8s.snapshot(api.get);
  assert.ok(api.calls.includes('/apis/resource.k8s.io/v1/resourceslices') && api.calls.includes('/apis/resource.k8s.io/v1beta1/resourceslices'), 'tried v1 first, then fell back');
  assert.ok(snap.dra && snap.dra.items.some(x => x.kind === 'ResourceSlice' && x.spec.devices[0].basic), 'the v1beta1 objects as the API gave them');
  const r = K8s.importSnapshot(store, snap, importSource, { t: 1765267200 });
  assert.deepEqual(r.missing, []); assert.deepEqual(r.errors, []);
  for (const k of ['inventory', 'placement']) assert.ok(r.written[k] > 0, `${k} written`);
  assert.ok((r.written.log || 0) + (r.written.change || 0) > 0, 'events become logs or changes');
  // v1beta1 devices still give GPU UUIDs (attributes under `basic`)
  const uuids = [...store.scan('inventory', {})].flatMap(x => (x.gpus || []).map(g => g.uuid)).filter(u => /^GPU-c00c1d2e/.test(String(u)));
  assert.ok(uuids.length > 0, 'GPU UUIDs from v1beta1 ResourceSlices');
  // the same snapshot again: events and placements are already held; nothing new but a node inventory sample
  const again = K8s.importSnapshot(store, await K8s.snapshot(api.get), importSource, { t: 1765267200 });
  assert.equal((again.written.log || 0) + (again.written.change || 0) + (again.written.placement || 0), 0, JSON.stringify(again.written));
});

test('no RBAC for events, and no DRA API: reported, and the rest still imported', async () => {
  const routes = cluster({ dra: null }); routes['/api/v1/events'] = 403;
  const store = await openStore(tmp()), r = K8s.importSnapshot(store, await K8s.snapshot(fakeApi(routes).get), importSource, { t: 1765267200 });
  assert.deepEqual(r.missing, ['k8s-events'], 'DRA absent is normal, events unreadable is said');
  assert.ok(r.written.inventory > 0);
  const broken = cluster({ dra: null }); broken['/api/v1/nodes'] = 500;
  const r2 = K8s.importSnapshot(store, await K8s.snapshot(fakeApi(broken).get), importSource, { t: 1765267200 });
  assert.match(r2.errors.join(), /nodes: GET \/api\/v1\/nodes: HTTP 500/);
});

test('watch: rounds repeat until stopped, and a failing round is logged, not thrown', async () => {
  const store = await openStore(tmp()), lines = [];
  let n = 0; const get = async p => { n++; if (n === 1) throw new Error('connection refused'); return fakeApi(cluster({ dra: null })).get(p); };
  const w = K8s.watch(store, importSource, { everyS: 0.05, get, log: l => lines.push(l) });
  await new Promise(r => setTimeout(r, 400)); w.stop();
  assert.match(lines.join('\n'), /k8s: .*connection refused/);
  assert.ok(lines.some(l => /inventory \d+/.test(l)), lines.join('\n'));
});

test('inCluster needs the service host and a mounted token; apiClient sends the token and trusts only the cluster CA', async t => {
  const sa = tmp();
  assert.equal(K8s.inCluster({}, sa), false);
  fs.writeFileSync(path.join(sa, 'token'), 'sa-token-123\n');
  assert.equal(K8s.inCluster({ KUBERNETES_SERVICE_HOST: '10.0.0.1' }, sa), true);
  const k = path.join(sa, 'k.pem'), c = path.join(sa, 'ca.crt');
  const ssl = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', k, '-out', c, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { encoding: 'utf8' });
  if (ssl.status !== 0) { t.skip('no openssl'); return; }
  const seen = [];
  const srv = https.createServer({ key: fs.readFileSync(k), cert: fs.readFileSync(c) }, (req, res) => {
    seen.push([req.url, req.headers.authorization]);
    if (req.url === '/api/v1/nodes') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ items: [] })); }
    else if (req.url === '/api/v1/events') { res.statusCode = 403; res.end('{}'); }
    else { res.statusCode = 500; res.end('boom'); }
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const get = K8s.apiClient({ host: '127.0.0.1', port: srv.address().port, saDir: sa });
    assert.deepEqual(await get('/api/v1/nodes'), { items: [] });
    assert.equal(await get('/api/v1/events'), null, '403: no RBAC → null');
    await assert.rejects(get('/api/v1/pods'), /HTTP 500/);
    assert.deepEqual(seen[0], ['/api/v1/nodes', 'Bearer sa-token-123']);
    // a server whose certificate the cluster CA didn't sign is refused
    const other = tmp(); fs.writeFileSync(path.join(other, 'token'), 'x');
    spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(other, 'k'), '-out', path.join(other, 'ca.crt'), '-days', '1', '-subj', '/CN=other']);
    await assert.rejects(K8s.apiClient({ host: '127.0.0.1', port: srv.address().port, saDir: other })('/api/v1/nodes'));
  } finally { srv.close(); }
});

test('fleetops pull k8s outside a cluster says how to get the same data with kubectl', () => {
  const env = { ...process.env }; delete env.KUBERNETES_SERVICE_HOST;
  const r = spawnSync(process.execPath, [CLI, 'pull', 'k8s', '--store', tmp()], { encoding: 'utf8', env });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /runs inside the cluster[\s\S]*kubectl get nodes -o json > nodes\.json, then fleetops data import k8s-nodes/);
});
