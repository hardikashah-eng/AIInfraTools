// kv-tiers on FreeInference agent-trace requests: block_ids of 16-token blocks, the cache block, TTLs, models, and the
// checks that keep a wrong block size from going unnoticed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { requests, analyse, serve, traceBlock, regroup, blockCheck, ttlTable, costs } from '../src/kv-tiers.mjs';
import { readRecords } from '../src/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EX = path.join(ROOT, 'examples', 'freeinference-requests.jsonl');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'kv-tiers', ...args], { encoding: 'utf8', cwd: ROOT });
const fi = (o) => Object.assign({ session_id: 's', step: 0, start_ms: 0, end_ms: 1000, prompt_tokens: 32, completion_tokens: 10, block_ids: [1, 2] }, o);

test('the tokens per hash come from the trace: block_tokens, 16 for block_ids, else the caller decides', () => {
  assert.equal(traceBlock([{ block_tokens: 256, block_ids: [1] }]), 256);
  assert.equal(traceBlock([{ block_ids: [1] }]), 16);
  assert.equal(traceBlock([{ hash_ids: [1] }]), null);
  assert.equal(traceBlock([{ nope: 1 }, { block_tokens: 'x', block_ids: [1] }]), 16);
  assert.equal(traceBlock([]), null);
});

test('regroup keeps every k-th chained hash and the last', () => {
  assert.deepEqual(regroup([1, 2, 3, 4, 5, 6, 7, 8, 9], 4), [4, 8, 9]);
  assert.deepEqual(regroup([1, 2, 3, 4, 5, 6, 7, 8], 4), [4, 8]);
  assert.deepEqual(regroup([1, 2, 3], 1), [1, 2, 3]);
  assert.deepEqual(regroup([7], 16), [7]);
  assert.deepEqual(regroup([], 16), []);
});

test('FreeInference requests: arrival and completion, the trace tokenizer first, sessions, models, regrouped blocks', () => {
  const r = requests([
    fi({ start_ms: 5000, end_ms: 9000, input_tokens: 40, prompt_tokens: 99, model: 'm1', session: 'top', session_id: 'sub', block_ids: [1, 2, 3, 4] }),
    fi({ start_ms: 1000, end_ms: 500, block_ids: [1] }), // a completion before the arrival is not believed
  ], 16, { group: 2, byModel: true });
  assert.deepEqual(r.map(q => q.t), [1, 5]);
  assert.equal(r[0].end, 1);
  assert.equal(r[1].end, 9);
  assert.equal(r[1].isl, 40); // input_tokens (the blocks' tokenizer) over the provider's prompt_tokens
  assert.equal(r[1].osl, 10);
  assert.equal(r[1].blocks, 4);
  assert.deepEqual(r[1].hashes, ['m1\u00002', 'm1\u00004']);
  assert.equal(r[1].session, 'top');
  assert.equal(r[0].hashes[0], 1); // no model: the hash is kept as it is
  // prompt_tokens when the trace's own count is missing; the blocks when neither is there
  assert.equal(requests([fi({ input_tokens: undefined, prompt_tokens: 50 })], 16)[0].isl, 50);
  assert.equal(requests([{ start_ms: 0, block_ids: [1, 2, 3] }], 16)[0].isl, 48);
});

test('a block size that does not fit the prompts is caught', () => {
  const reqs = requests(readRecords(EX), 16);
  assert.equal(blockCheck(reqs, 16).fits, true);
  const wrong = blockCheck(reqs, 512);
  assert.equal(wrong.fits, false);
  assert.ok(wrong.tokensPerHash > 14 && wrong.tokensPerHash < 17);
  assert.equal(blockCheck(requests([{ t: 0, hash_ids: [1], input_length: 10 }], 512), 512), null); // single blocks say nothing
});

test('TTL: a read hits while the previous read is in flight or completed within the TTL; first reads miss', () => {
  // A at 0–5 s; B arrives at 3 s while A is in flight; C arrives at 100 s, 92 s after B completed at 8 s
  const reqs = requests([
    { start_ms: 0, end_ms: 5000, block_ids: [1, 2], input_tokens: 32 },
    { start_ms: 3000, end_ms: 8000, block_ids: [1, 2, 3], input_tokens: 48 },
    { start_ms: 100000, end_ms: 101000, block_ids: [1, 2, 3], input_tokens: 48 },
  ], 16);
  const acc = analyse(reqs, { block: 16, countOutput: false });
  assert.deepEqual([...acc.sharedGap].map(x => (Number.isFinite(x) ? x : 'inf')), ['inf', 'inf', -2, -2, 'inf', 92, 92, 92]);
  const inf = { gpu: 1e9 };
  assert.equal(serve(acc, inf, 0).by.gpu, 32); // B's two in-flight blocks
  assert.equal(serve(acc, inf, 60).by.gpu, 32); // C's blocks expired after 92 s
  assert.equal(serve(acc, inf, 120).by.gpu, 32 + 48);
  assert.equal(serve(acc, inf).by.gpu, 32 + 48); // no TTL
  // the latest completion counts: a later, longer reader keeps the block alive
  const r2 = requests([{ start_ms: 0, end_ms: 50000, block_ids: [1], input_tokens: 16 }, { start_ms: 1000, end_ms: 2000, block_ids: [1], input_tokens: 16 }, { start_ms: 80000, end_ms: 81000, block_ids: [1], input_tokens: 16 }], 16);
  const a2 = analyse(r2, { block: 16, countOutput: false });
  assert.equal(a2.sharedGap[2], 30);
});

test('a TTL bounds node-local tiers per replica and the shared tier fleet-wide', () => {
  const reqs = requests([
    { start_ms: 0, end_ms: 1000, block_ids: [1, 2], session: 'a', input_tokens: 32 },
    { start_ms: 2000, end_ms: 3000, block_ids: [1, 2], session: 'b', input_tokens: 32 },
    { start_ms: 400000, end_ms: 401000, block_ids: [1, 2], session: 'a', input_tokens: 32 },
  ], 16);
  const acc = analyse(reqs, { block: 16, replicas: 2, routing: 'round-robin', countOutput: false });
  // round-robin: 0 → replica 0, 1 → replica 1, 2 → replica 0. Request 2's local gap is from request 0 (399 s), its
  // shared gap from request 1 (397 s): a 398 s TTL misses locally and hits in the shared tier
  assert.equal(acc.localGap[4], 399);
  assert.equal(acc.sharedGap[4], 397);
  const s = serve(acc, { gpu: 100, shared: 100 }, 398);
  assert.equal(s.by.gpu, 0);
  assert.equal(s.by.shared, 32 + 32);
});

test('ttlTable: the hit at the tiers given and with every tier unlimited, per TTL', () => {
  const reqs = requests(readRecords(EX), 16);
  const acc = analyse(reqs, { block: 16 });
  const c = costs({ model: 'glm-5.1', gpu: 'H200', tp: 8 });
  const t = ttlTable(acc, reqs, c, { gpu: 1e3 }, 16, [1, 300, Infinity]);
  assert.equal(t.length, 3);
  assert.ok(t[0].unlimited <= t[1].unlimited && t[1].unlimited <= t[2].unlimited);
  assert.ok(t[2].hit <= t[2].unlimited);
  assert.equal(t[0].unlimited, 0); // the example's steps are seconds apart and its requests take 6 s
});

test('CLI: FreeInference rows at their own block size, a TTL table, a coarser cache block, and its errors', () => {
  const j = cli(['--trace', EX, '--model', 'glm-5.1', '--gpu', 'H200', '--tp', '8', '--ttls', '1,300,none', '--json']);
  assert.equal(j.status, 0, j.stderr);
  const r = JSON.parse(j.stdout);
  assert.equal(r.inputs.block, 16);
  assert.equal(r.inputs.blockSource, 'trace');
  assert.equal(r.inputs.requests, 26);
  assert.equal(r.inputs.warning, undefined);
  assert.deepEqual(r.byTtl.map(x => x.ttl), [1, 300, null]);
  const coarse = JSON.parse(cli(['--trace', EX, '--model', 'glm-5.1', '--gpu', 'H200', '--tp', '8', '--cache-block', '64', '--ttl', '300', '--json']).stdout);
  assert.equal(coarse.inputs.cacheBlock, 64);
  assert.equal(coarse.inputs.ttl, 300);
  assert.ok(coarse.inputs.blockAccesses < r.inputs.blockAccesses);
  assert.ok(Math.abs(coarse.now.hit - r.byTtl[1].hit) < 0.1);
  // the old default read 16-token hashes as 512-token blocks: now it says so
  const wrong = JSON.parse(cli(['--trace', EX, '--model', 'glm-5.1', '--gpu', 'H200', '--tp', '8', '--block', '512', '--json']).stdout);
  assert.match(wrong.inputs.warning, /16 tokens per hash, but the block is 512/);
  const text = cli(['--trace', EX, '--model', 'glm-5.1', '--gpu', 'H200', '--tp', '8', '--ttls', '60,none', '--by-model']);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Hit by cache lifetime \(TTL\)/);
  assert.match(text.stdout, /block reads of 16 tokens/);
  for (const [args, msg] of [[['--cache-block', '24'], /multiple of the trace's block/], [['--ttl', '-1'], /--ttl/], [['--ttls', '5,x'], /--ttls/], [['--block', '0'], /--block/]]) {
    const e = cli(['--trace', EX, ...args]);
    assert.equal(e.status, 2, args.join(' '));
    assert.match(e.stderr, msg);
  }
});

test('CLI: a trace too large to hold is refused with the cache block that fits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kv-big-'));
  const f = path.join(dir, 'big.jsonl');
  fs.writeFileSync(f, Array.from({ length: 30 }, (_, i) => JSON.stringify({ start_ms: i * 1000, block_ids: Array.from({ length: 40 }, (_, k) => k + 1) })).join('\n') + '\n');
  const e = cli(['--trace', f, '--max-reads', '500']);
  assert.equal(e.status, 2);
  assert.match(e.stderr, /1,200 block reads of 16 tokens .* --cache-block 64/);
  assert.equal(cli(['--trace', f, '--max-reads', '500', '--cache-block', '64', '--json']).status, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
