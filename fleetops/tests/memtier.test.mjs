import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as M from '../src/adapters/memtier.mjs';
import { memtierReport } from '../src/memtier.mjs';
import { MemStore } from '../src/memstore.mjs';
import { validate } from '../src/schema.mjs';
import { sniff } from '../src/bundle.mjs';
import { openStore } from '../src/store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), FX = path.join(here, 'fixtures'), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const MOON = fs.readFileSync(path.join(FX, 'mooncake-master.prom'), 'utf8'), LMC = fs.readFileSync(path.join(FX, 'lmcache-worker.prom'), 'utf8');
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
const T = 1.79e9, GB = 2 ** 30;
// scale every number in a Prometheus text (a later snapshot of the same counters)
const bump = (text, f) => text.replace(/^([^#\s][^\s]*) ([\d.]+)$/gm, (_, k, v) => `${k} ${f(k, +v)}`);

test('Mooncake master: the cluster DRAM tier, its segments (node from host:port), NVMe-oF as ssd; an empty DFS tier is left out', () => {
  const r = M.mooncakeMaster(MOON, { server: 'mc-master', t: T, pools: ['chat'] });
  assert.deepEqual(r.map(x => [x.tier, x.segment ?? '', x.node ?? '']), [['dram', '', ''], ['ssd', '', ''], ['dram', 'gpu-node-1:12345', 'gpu-node-1'], ['dram', 'gpu-node-2:12345', 'gpu-node-2'], ['ssd', 'nvme-pool-a:9000', 'nvme-pool-a']]);
  assert.deepEqual(r[0], { t: T, server: 'mc-master', source: 'mooncake', pools: ['chat'], tier: 'dram', capacityBytes: 1030792151040, usedBytes: 1009317314560, keys: 1843021, clients: 16, evictions: 412, evictedBytes: 3298534883328, allocFailures: 37, lookups: 9120044, misses: 2736013 });
  assert.equal(r[1].capacityBytes, 7696581394432);
  assert.equal(r[3].usedBytes, 476741369856);
  for (const x of r) assert.deepEqual(validate('memtier', x), []);
  assert.deepEqual(M.mooncakeMaster('vllm:num_requests_running 1\n'), []);
  assert.equal(M.mooncakeMaster(MOON.replace(/^(#.*?|)(master_|segment_|nof_)/gm, '$1mooncake_$2'))[0].capacityBytes, 1030792151040);
});

test('LMCache: a dram record per worker (histograms skipped), and the remote backend when it is used', () => {
  const r = M.lmcache(LMC, { node: 'gpu-node-7', pool: 'chat', t: T, capacityBytes: 100 * GB });
  assert.deepEqual(r.map(x => [x.server, x.tier, x.segment]), [['gpu-node-7', 'dram', 'worker 0'], ['lmcache-remote', 'remote', 'worker 0'], ['gpu-node-7', 'dram', 'worker 1']]);
  assert.deepEqual(r[0], { t: T, node: 'gpu-node-7', source: 'lmcache', pool: 'chat', model: 'llama-70b', segment: 'worker 0', server: 'gpu-node-7', tier: 'dram', capacityBytes: 100 * GB, usedBytes: 85899345920, requestedTokens: 8000000, hitTokens: 5200000, evictions: 120, slowReads: 3, healthy: 1 });
  assert.deepEqual(r[1], { t: T, node: 'gpu-node-7', source: 'lmcache', pool: 'chat', model: 'llama-70b', segment: 'worker 0', server: 'lmcache-remote', tier: 'remote', usedBytes: 1099511627776, readBytes: 53687091200, pingErrors: 2, latencyMs: 4.5 });
  assert.deepEqual(M.lmcache(LMC, { t: T }).map(x => x.tier), ['remote'], 'no node: nothing to name the local tier by; the remote one keeps its name');
});

test('schema: server and tier are required, and the tier is one of the known ones', () => {
  assert.deepEqual(validate('memtier', { t: T, server: 's' }), ['tier is required']);
  assert.match(validate('memtier', { t: T, server: 's', tier: 'hbm' })[0], /tier "hbm" is not one of dram, cxl, ssd, dfs, remote/);
});

test('report: full (failed puts), slow (slow reads), near-full, thrashing, unhealthy and ok; segments roll up; pools via placements', () => {
  const s = new MemStore();
  // Mooncake: two snapshots 30 min apart; 5 more failed puts, 600k more lookups of which 180k failed
  s.append('memtier', M.mooncakeMaster(MOON, { server: 'mc', t: T }));
  s.append('memtier', M.mooncakeMaster(bump(MOON, (k, v) => (/alloc_failures/.test(k) ? v + 5 : /get_replica_list_requests/.test(k) ? v + 6e5 : /get_replica_list_failures/.test(k) ? v + 1.8e5 : v)), { server: 'mc', t: T + 1800 }));
  // LMCache on gpu-node-7: 2 workers, 3 more slow reads on worker 0, 160 GB local cache of 200 GB configured
  s.append('memtier', M.lmcache(LMC, { node: 'gpu-node-7', t: T, capacityBytes: 100 * GB }));
  s.append('memtier', M.lmcache(bump(LMC, (k, v) => (/num_slow_retrieval_by_time/.test(k) && /worker_id="0"/.test(k) ? v + 3 : /num_requested_tokens/.test(k) ? v + 1e6 : /num_hit_tokens/.test(k) ? v + 6e5 : v)), { node: 'gpu-node-7', t: T + 1800, capacityBytes: 100 * GB }));
  // a CXL pool near full, a Redis tier evicting its whole size with few hits, an unhealthy one, a healthy one
  s.append('memtier', [
    { t: T + 1700, server: 'cxl-pool-1', tier: 'cxl', capacityBytes: 1000 * GB, usedBytes: 900 * GB, source: 'custom' },
    { t: T, server: 'redis-kv', tier: 'dram', capacityBytes: 100 * GB, usedBytes: 80 * GB, evictedBytes: 0, lookups: 1000, misses: 0, pool: 'rag' },
    { t: T + 1700, server: 'redis-kv', tier: 'dram', capacityBytes: 100 * GB, usedBytes: 80 * GB, evictedBytes: 70 * GB, lookups: 2000, misses: 800, pool: 'rag' },
    { t: T + 1700, server: 'kv-appliance', tier: 'remote', healthy: 0, capacityBytes: 10 * GB, usedBytes: 1 * GB },
    { t: T + 1700, server: 'spare', tier: 'dram', capacityBytes: 100 * GB, usedBytes: 10 * GB, lookups: 10, misses: 1 },
  ]);
  s.append('placement', [{ t: T, job: 'chat', start: T - 3600, node: 'gpu-node-7', gpuCount: 8 }, { t: T, job: 'batch', pool: 'offline', start: T - 3600, devices: [{ node: 'gpu-node-1', gpu: '0' }] }]);
  s.append('serving', [{ t: T + 1500, pool: 'chat', windowS: 300, rate: 10, ttftP99: 1.8, kvUsage: 0.97 }]);
  const r = memtierReport(s, { from: T - 60, to: T + 1800 });
  assert.deepEqual(r.tiers.map(t => [t.server, t.tier, t.verdict]), [
    ['kv-appliance', 'remote', 'unhealthy'], ['mc', 'dram', 'full'], ['redis-kv', 'dram', 'thrashing'], ['gpu-node-7', 'dram', 'slow'],
    ['cxl-pool-1', 'cxl', 'near-full'], ['mc', 'ssd', 'ok'], ['spare', 'dram', 'ok'], ['lmcache-remote', 'remote', 'no-data'],
  ]);
  const by = k => r.tiers.find(t => `${t.server}|${t.tier}` === k);
  const mc = by('mc|dram');
  assert.equal(mc.allocFailures, 5);
  assert.ok(Math.abs(mc.hitRate - 0.7) < 1e-9);
  assert.equal(mc.hitBasis, 'lookups');
  assert.equal(mc.segments, 2, 'segments counted, the cluster record used for the totals');
  assert.equal(mc.usedBytes, 1009317314560);
  assert.deepEqual([mc.fullest.segment, mc.fullest.node], ['gpu-node-1:12345', 'gpu-node-1']);
  assert.deepEqual(mc.pools.map(p => p.pool), ['offline'], 'the pool placed on a node that mounted a segment');
  assert.match(mc.why, /2% free of 960 GB, 5 put\(s\) failed to allocate; pools offline recompute/);
  const lm = by('gpu-node-7|dram');
  assert.equal(lm.capacityBytes, 200 * GB, 'no cluster record: the workers add up');
  assert.equal(lm.slowReads, 3);
  assert.ok(Math.abs(lm.hitRate - 0.6) < 1e-9);
  assert.equal(lm.hitBasis, 'tokens');
  assert.deepEqual(lm.pools, [{ pool: 'chat', ttftP99: 1.8, kvUsage: 0.97 }], 'a serving pool of the job\'s name, placed on the node');
  const rd = by('redis-kv|dram');
  assert.equal(rd.churn, 0.7);
  assert.ok(Math.abs(rd.hitRate - 0.2) < 1e-9);
  assert.match(rd.why, /70\.0 GB evicted in the window, 70% of its 100 GB, hit rate 20%; pools rag/);
  assert.equal(by('lmcache-remote|remote').pingErrors, 0, 'the same total in both samples: no new ping errors');
  assert.deepEqual(r.totals, { unhealthy: 1, full: 1, thrashing: 1, slow: 1, 'near-full': 1, ok: 2, 'no-data': 1 });
});

test('a restarted counter counts from zero; one sample gives gauges but no growth; an empty store reports nothing', () => {
  const s = new MemStore();
  s.append('memtier', [
    { t: T, server: 'a', tier: 'dram', evictions: 100, capacityBytes: 10, usedBytes: 5 },
    { t: T + 60, server: 'a', tier: 'dram', evictions: 130 },
    { t: T + 120, server: 'a', tier: 'dram', evictions: 20 },
  ]);
  const a = memtierReport(s, { from: T - 1, to: T + 120 }).tiers[0];
  assert.equal(a.evictions, 50);
  assert.equal(a.capacityBytes, undefined, 'gauges are the latest sample\'s');
  assert.equal(a.verdict, 'ok');
  assert.deepEqual(memtierReport(new MemStore(), { from: T, to: T + 1 }), { from: T, to: T + 1, tiers: [], totals: {} });
});

test('CLI: import mooncake and lmcache, sniff them in bundles, and report', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fo-mem-')), 's');
  const f2 = path.join(path.dirname(dir), 'mooncake-later.prom');
  fs.writeFileSync(f2, bump(MOON, (k, v) => (/alloc_failures/.test(k) ? v + 2 : v)));
  for (const [src, f, t, extra] of [['mooncake', path.join(FX, 'mooncake-master.prom'), '2026-12-08T18:00:00Z', ['--server', 'mc', '--pool', 'chat,code']], ['mooncake', f2, '2026-12-08T18:20:00Z', ['--server', 'mc', '--pool', 'chat,code']],
    ['lmcache', path.join(FX, 'lmcache-worker.prom'), '2026-12-08T18:20:00Z', ['--node', 'gpu-node-7', '--capacity-gb', '100']]]) {
    const im = run(['data', 'import', src, f, '--store', dir, '--t', t, ...extra]);
    assert.equal(im.status, 0, im.stderr);
  }
  assert.equal((await openStore(dir)).query('memtier', {}).length, 13);
  const out = run(['memtier', '--store', dir, '--to', '2026-12-08T18:30:00Z', '--window', '1h']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /FULL {6}mc \(dram\) {2}940 GB of 960 GB used, 2% free, 2 segment\(s\)\n {10}2 failed allocation\(s\)\n {10}fullest segment gpu-node-1:12345 \(gpu-node-1\): 1% free/);
  assert.match(out.stdout, /pool chat\n {10}pool code/);
  assert.match(out.stdout, /→ add memory or segments to mc \(dram\)/);
  const j = JSON.parse(run(['memtier', '--store', dir, '--to', '2026-12-08T18:30:00Z', '--json']).stdout).memtier;
  assert.equal(j.tiers.find(t => t.server === 'mc' && t.tier === 'dram').allocFailures, 2);
  assert.equal(sniff('metrics/mooncake.prom', MOON), 'mooncake');
  assert.equal(sniff('metrics/worker.prom', LMC), 'lmcache');
  assert.equal(sniff('metrics/worker.prom', LMC + 'vllm:num_requests_running 1\n'), 'vllm', 'a vLLM worker with LMCache stays a vllm import');
  assert.match(run(['memtier', '--store', path.join(path.dirname(dir), 'empty')]).stdout, /none in the store/);
});
