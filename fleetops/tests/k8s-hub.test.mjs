// The hub's POST /v1/k8s through the real server, and what fleetops cluster-watcher refuses before it starts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'fleetops.mjs');
const env = { ...process.env }; delete env.KUBERNETES_SERVICE_HOST; delete env.FLEETOPS_TOKEN; delete env.FLEETOPS_EGRESS_ALLOW;
const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', env });

test('POST /v1/k8s: the ingest role, a site and a batch in the right shape; then the placement is readable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-k8sh-')), tokens = path.join(dir, 'tokens.jsonl');
  const tok = (name, roles) => run('token', 'create', '--tokens', tokens, '--name', name, '--roles', roles).stdout.match(/fo_\S+/)[0];
  const ingest = tok('c', 'ingest'), read = tok('r', 'read'), port = 20000 + Math.floor(Math.random() * 20000);
  const p = spawn(process.execPath, [CLI, 'serve', '--port', String(port), '--store', path.join(dir, 's'), '--tokens', tokens], { env, stdio: 'ignore' });
  const url = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; ; i++) { try { if ((await fetch(`${url}/healthz`)).ok) break; } catch { if (i > 100) throw new Error('no server'); } await new Promise(r => setTimeout(r, 100)); }
    const b = { version: 1, clusterId: 'abcdef0123456789', records: { placement: [{ t: 1766900000, start: 1766900000, job: 'a', pod: 'a', namespace: 'ml', node: 'n1', gpuCount: 1, source: 'kubernetes' }] } };
    const post = (body, h = {}) => fetch(`${url}/v1/k8s`, { method: 'POST', body: h['content-encoding'] ? body : JSON.stringify(body), headers: { authorization: `Bearer ${ingest}`, 'x-fleetops-site': 'east', ...h } });
    assert.equal((await post(b, { authorization: 'Bearer nope' })).status, 401);
    assert.equal((await post(b, { authorization: `Bearer ${read}` })).status, 403);
    assert.equal((await post(b, { 'x-fleetops-site': 'bad site' })).status, 400);
    assert.equal((await post({ ...b, version: 2 })).status, 400);
    assert.equal((await post(zlib.gzipSync(Buffer.alloc(80 << 20, 32)), { 'content-encoding': 'gzip' })).status, 413, 'a small body that unpacks to 80 MB');
    const ok = await post(zlib.gzipSync(JSON.stringify(b)), { 'content-encoding': 'gzip' });
    assert.equal(ok.status, 200); assert.equal((await ok.json()).written.placement, 1);
    const got = await (await fetch(`${url}/api/query?kind=placement`, { headers: { authorization: `Bearer ${read}` } })).json();
    assert.deepEqual(got.map(r => [r.site, r.pod]), [['east', 'a']]);
  } finally { p.kill(); }
});

test('cluster-watcher: usage errors exit 2 and name the flag; outside a cluster it says where it runs', () => {
  const ok = ['--hub', 'https://hub.example.com', '--site', 'east'];
  for (const [a, re] of [[[], /--hub/], [['--hub', 'ftp://x', '--site', 'east'], /--hub/], [['--hub', 'https://x'], /--site/], [[...ok, '--every', '2m'], /--every/], [[...ok, '--listen', 'x'], /--listen/]]) {
    const r = run('cluster-watcher', ...a); assert.equal(r.status, 2, a.join(' ')); assert.match(r.stderr, re);
  }
  const r = run('cluster-watcher', ...ok); assert.equal(r.status, 1); assert.match(r.stderr, /inside the cluster/);
});
