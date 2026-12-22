import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { planDeployment } from '../src/serving.mjs';

// --min-replicas / --max-replicas on `fleetops serving deploy --autoscale`: an explicit 0 used to read as "unset" and
// silently became the default bounds; a --max-replicas under the default floor was silently raised to it.
const here = path.dirname(fileURLToPath(import.meta.url)), cli = path.join(here, '..', 'tools', 'fleetops.mjs'), run = promisify(execFile);
// 60 req/s of llama33-70b on H100 sizes to many instances, so the default floor (a quarter of them) is well above 1
const BASE = { model: 'llama33-70b', gpu: 'H100', rate: 60, name: 'chat', autoscale: true };
const scaled = d => d.docs.find(x => x.kind === 'ScaledObject').spec;

test('the sized layout is big enough for these cases to tell the bounds apart', () => {
  const d = planDeployment(BASE);
  assert.ok(d.layout.instances >= 8, `instances ${d.layout.instances}`);
  const so = scaled(d);
  assert.equal(so.minReplicaCount, Math.ceil(d.layout.instances / 4), 'default floor: a quarter of the sized instances');
  assert.equal(so.maxReplicaCount, d.layout.instances, 'default ceiling: the sized instances');
});

test('--min-replicas 0 is refused with the reason, not swapped for the default floor', () => {
  assert.throws(() => planDeployment(Object.assign({ minReplicas: 0 }, BASE)), /--min-replicas 0: scale-to-zero can't work here.*vllm:num_requests_waiting/);
});

test('--max-replicas 0 is refused, not swapped for the sized instances', () => {
  assert.throws(() => planDeployment(Object.assign({ maxReplicas: 0 }, BASE)), /--max-replicas 0 would never run a replica/);
});

test('bounds that are not whole numbers of at least 1, or a min above the max, are refused', () => {
  for (const bad of [{ minReplicas: -1 }, { minReplicas: 1.5 }, { minReplicas: NaN }, { maxReplicas: -2 }, { maxReplicas: 2.5 }])
    assert.throws(() => planDeployment(Object.assign({}, BASE, bad)), /must be a whole number of replicas, 1 or more/, JSON.stringify(bad));
  assert.throws(() => planDeployment(Object.assign({ minReplicas: 8, maxReplicas: 4 }, BASE)), /--min-replicas 8 is more than --max-replicas 4/);
});

test('explicit bounds are kept as given', () => {
  assert.deepEqual([scaled(planDeployment(Object.assign({ minReplicas: 1 }, BASE))).minReplicaCount], [1]);
  const both = scaled(planDeployment(Object.assign({ minReplicas: 2, maxReplicas: 5 }, BASE)));
  assert.deepEqual([both.minReplicaCount, both.maxReplicaCount], [2, 5]);
  // a --max-replicas under the default floor caps the floor instead of being raised to it
  const capped = scaled(planDeployment(Object.assign({ maxReplicas: 3 }, BASE)));
  assert.deepEqual([capped.minReplicaCount, capped.maxReplicaCount], [3, 3]);
});

test('without --autoscale the bounds are not used, so they are not checked', () => {
  const d = planDeployment(Object.assign({}, BASE, { autoscale: false, minReplicas: 0 }));
  assert.equal(d.docs.some(x => x.kind === 'ScaledObject'), false);
});

test('CLI: --min-replicas 0 exits non-zero with the reason and writes no manifest', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replica-bounds-')), out = path.join(dir, 'chat.yaml');
  try {
    const r = await run(process.execPath, [cli, 'serving', 'deploy', '--model', 'llama33-70b', '--gpu', 'H100', '--rate', '60', '--autoscale', '--min-replicas', '0', '--out', out, '--store', path.join(dir, 'store')],
      { env: Object.assign({}, process.env, { PATH: '/nonexistent' }) }).then(() => ({ code: 0 }), e => e);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /scale-to-zero can't work here/);
    assert.equal(fs.existsSync(out), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
