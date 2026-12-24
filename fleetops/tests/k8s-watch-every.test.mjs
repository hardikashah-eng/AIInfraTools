// `fleetops pull k8s --every SECONDS` and `fleetops serve --watch-k8s SECONDS`: a value that is not a number of seconds,
// or one longer than a Node.js timer keeps (2^31 - 1 ms, nodejs.org/api/timers.html), used to become a 1 ms delay, so
// the watch listed every node, pod and event from the API server back to back. Now each is a usage error (exit 2)
// before anything is read, and the watch itself refuses such a delay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as K8s from '../src/k8s-watch.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fo-k8severy-'));
const outside = () => { const env = { ...process.env }; delete env.KUBERNETES_SERVICE_HOST; delete env.FLEETOPS_WATCH_K8S; return env; };
const run = (args, env = outside()) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, timeout: 15000 });
const UNUSABLE = ['2m', 'abc', '', '0', '-5', 'Infinity', '3000000'];

test('everySeconds: whole or decimal seconds up to 2,147,483; under 15 reads as 15; anything else names the flag', () => {
  assert.equal(K8s.EVERY_MAX_S, 2147483);
  assert.deepEqual(K8s.everySeconds('120'), { seconds: 120 });
  assert.deepEqual(K8s.everySeconds('1e3'), { seconds: 1000 });
  assert.deepEqual(K8s.everySeconds('5'), { seconds: 15 });
  assert.deepEqual(K8s.everySeconds('2147483'), { seconds: 2147483 });
  for (const v of [...UNUSABLE, true]) {
    const r = K8s.everySeconds(v);
    assert.equal(r.seconds, undefined, `${v} is refused`);
    assert.match(r.error, /^--every takes the seconds between reads of the cluster/);
  }
  assert.match(K8s.everySeconds('2m').error, /got "2m"/);
  assert.match(K8s.everySeconds(true).error, /got no value/);
  assert.match(K8s.everySeconds('2m', '--watch-k8s').error, /^--watch-k8s /);
});

test('watch refuses a delay a timer cannot keep, before any request', () => {
  for (const everyS of [NaN, 0, -1, Infinity, 3000000]) {
    let calls = 0;
    const get = async () => { calls++; return null; };
    let w = null, err = null;
    try { w = K8s.watch({}, () => ({}), { everyS, get, log: () => {} }); } catch (e) { err = e; }
    if (w) w.stop();   // a watch that started must not outlive the test
    assert.ok(err instanceof RangeError, `everyS ${everyS} is refused`);
    assert.equal(calls, 0, `no API request for everyS ${everyS}`);
  }
});

test('watch with a usable delay waits for it: one round, not a round every millisecond', async () => {
  let calls = 0;
  const get = async () => { calls++; return null; };
  const w = K8s.watch({}, () => ({}), { everyS: 120, get, log: () => {} });
  await new Promise(r => setTimeout(r, 300)); w.stop();
  // one round reads nodes, pods, events and the DRA versions: a handful of requests, not thousands
  assert.ok(calls > 0 && calls < 20, `${calls} requests in 300 ms`);
});

test('fleetops pull k8s --every it cannot use is exit 2 naming --every, before the in-cluster check', () => {
  for (const v of UNUSABLE) {
    const r = run(['pull', 'k8s', '--store', tmp(), '--every', v]);
    assert.equal(r.status, 2, `--every ${JSON.stringify(v)}: ${r.stderr}`);
    assert.match(r.stderr, /^error: --every takes the seconds between reads of the cluster/);
    assert.doesNotMatch(r.stderr, /runs inside the cluster/);
  }
  const bare = run(['pull', 'k8s', '--store', tmp(), '--every']);
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /got no value/);
  const j = run(['pull', 'k8s', '--store', tmp(), '--every', '2m', '--json']);
  assert.equal(j.status, 2);
  assert.match(JSON.parse(j.stdout).error, /^--every takes/);
});

test('fleetops pull k8s --every it can use still says, outside a cluster, how to get the data with kubectl', () => {
  const r = run(['pull', 'k8s', '--store', tmp(), '--every', '120']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /runs inside the cluster/);
});

test('fleetops serve --watch-k8s (or FLEETOPS_WATCH_K8S) it cannot use is exit 2 before it listens', () => {
  const r = run(['serve', '--store', tmp(), '--port', '0', '--watch-k8s', '3000000']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /^error: --watch-k8s takes the seconds between reads of the cluster/);
  assert.doesNotMatch(r.stdout, /fleetops on http/);
  const e = run(['serve', '--store', tmp(), '--port', '0'], { ...outside(), FLEETOPS_WATCH_K8S: '2m' });
  assert.equal(e.status, 2, e.stderr);
  assert.match(e.stderr, /^error: FLEETOPS_WATCH_K8S takes the seconds/);
});
