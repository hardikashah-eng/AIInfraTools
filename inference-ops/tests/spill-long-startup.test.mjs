// A cloud replica whose startup is longer than one demand interval (an 8-minute startup at the 5-minute points the
// spill doc recommends for short peaks) serves nothing until its startup ends, in every interval that startup covers,
// not only the first. Before the fix, it served in full from the second interval on, so the requests the API carries
// during startups, and their cost, shrank as the points got finer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { simulate } from '../src/spill.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const api = { name: 'api', inPerMtok: 1, outPerMtok: 2 };
const isl = 1e6, osl = 0; // 1 per request at the API
// two replicas carry the 20 req/s over on-prem; their 8-minute startup leaves 20 req/s × 480 s = 9,600 requests to the API
const gpu = { name: 'cloud', rpsPerReplica: 10, gpusPerReplica: 4, pricePerGpuHour: 2, startupMin: 8, minHours: 1 };
const startupReq = 20 * 8 * 60;
const hourAt = min => simulate({ demand: Array(60 / min).fill(30), dt: min / 60, onpremRps: 10, gpu, api, isl, osl });

test('a startup longer than the interval keeps the replica idle until it ends', () => {
  const s = hourAt(5);
  assert.equal(s.replicaStarts, 2);
  // 0–5 min: nothing from the replicas; 5–10 min: ready at 8 min, so 2 of 5 minutes; full after that
  assert.ok(Math.abs(s.apiReq - (20 * 300 + 20 * 0.6 * 300)) < 1e-6, `API requests ${s.apiReq}`);
  assert.ok(Math.abs(s.onDemandReq - (20 * 3600 - startupReq)) < 1e-6);
});

test('the requests the API carries during a startup do not depend on the interval length', () => {
  for (const min of [1, 2, 5, 10, 15, 20, 30, 60]) {
    const s = hourAt(min);
    assert.equal(s.replicaStarts, 2, `${min}-minute points`);
    assert.ok(Math.abs(s.apiReq - startupReq) < 1e-6, `${min}-minute points: API requests ${s.apiReq}, expected ${startupReq}`);
    assert.ok(Math.abs(s.onDemandCost - 2 * 8) < 1e-9, `${min}-minute points: two replicas bill one hour each`);
  }
});

test('the command reports the same startup spill at 5-minute and 15-minute points', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spill-startup-'));
  try {
    const opts = path.join(dir, 'opts.json');
    // 0.001 a request at the API (1,000 input tokens at 1 per million): dearer than a replica at load, so on-demand
    // replicas start; reserved ones at 5 a GPU-hour cost more than on-demand plus the startups at the API
    fs.writeFileSync(opts, JSON.stringify({ isl: 1000, osl: 0, headroom: 0, onprem: { rps: 10 }, gpus: [{ name: 'cloud', rps_per_replica: 10, gpus_per_replica: 4, price_per_gpu_hour: 2, reserved_price_per_gpu_hour: 5, startup_min: 8, min_hours: 1 }], apis: [{ name: 'api', in_per_mtok: 1, out_per_mtok: 2 }] }));
    const run = min => {
      const t0 = Date.parse('2026-12-01T00:00:00Z'), f = path.join(dir, `d${min}.csv`);
      fs.writeFileSync(f, 't,rps\n' + Array.from({ length: 60 / min }, (_, i) => `${new Date(t0 + i * min * 60000).toISOString()},30`).join('\n') + '\n');
      const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'spill', '--demand', f, '--options', opts, '--json'], { encoding: 'utf8', cwd: ROOT });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout).runs.find(x => x.gpu === 'cloud');
    };
    const five = run(5), fifteen = run(15);
    assert.equal(five.reserved, 0); assert.equal(fifteen.reserved, 0);
    assert.ok(Math.abs(five.apiReq - startupReq) < 1e-6, `5-minute points: API requests ${five.apiReq}`);
    assert.ok(Math.abs(five.apiCost - fifteen.apiCost) < 1e-9, `API cost ${five.apiCost} at 5-minute points, ${fifteen.apiCost} at 15`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
