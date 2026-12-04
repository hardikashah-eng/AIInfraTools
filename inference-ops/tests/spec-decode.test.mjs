import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { curve, extend, expected, stepModel, stepTime, ridgeBatch, speedup, crossover, plan, draftCost } from '../src/spec-decode.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'spec-decode', ...args], { encoding: 'utf8', cwd: ROOT });

test('the acceptance curve never rises, and extends with the tail conditional acceptance', () => {
  assert.deepEqual(curve({ drafts: 100, perPos: [80, 82, 40] }), [0.8, 0.8, 0.4]);
  assert.throws(() => curve({ drafts: 0, perPos: [1] }), /no speculative drafts/);
  const e = extend([0.8, 0.6, 0.45], 5);
  assert.equal(e.length, 5);
  const q = (0.6 / 0.8 + 0.45 / 0.6) / 2;
  assert.ok(Math.abs(e[3] - 0.45 * q) < 1e-12 && Math.abs(e[4] - 0.45 * q * q) < 1e-12);
  assert.deepEqual(extend([0.5], 3).map(x => +x.toFixed(3)), [0.5, 0.25, 0.125]);
  assert.equal(expected([0.8, 0.6], 2), 2.4);
});

test('the step model: memory-bound at small batches, compute-bound past the ridge', () => {
  const m = stepModel({ model: 'llama33-70b', gpu: 'H100', tp: 4, ctx: 512 });
  const B = ridgeBatch(m);
  assert.ok(B > 50 && B < 1000, `ridge ${B}`);
  assert.ok(stepTime(m, 1, 3) / stepTime(m, 1, 0) < 1.01, 'extra positions are free at batch 1');
  assert.ok(stepTime(m, 4 * B, 3) / stepTime(m, 4 * B, 0) > 3.9, 'and cost k+1 times past the ridge');
  // long contexts: KV reads keep decoding memory-bound
  assert.equal(ridgeBatch(stepModel({ model: 'llama31-8b', ctx: 32768 })), Infinity);
  const c = [0.8, 0.6, 0.45];
  assert.ok(speedup(m, c, 3, 1, 0.02) > 2.5);
  assert.ok(speedup(m, c, 3, 1024, 0.02) < 1);
  const x = crossover(m, c, 3, 0.02);
  assert.ok(speedup(m, c, 3, x, 0.02) > 1 && speedup(m, c, 3, x + 1, 0.02) <= 1);
  assert.equal(crossover(stepModel({ model: 'llama31-8b', ctx: 32768 }), c, 3, 0.02), Infinity);
  assert.equal(crossover(m, [0.01], 1, 0.5), 0);
});

test('draft costs by method', () => {
  const t = stepModel({ model: 'llama33-70b' }).model;
  assert.equal(draftCost('ngram', t), 0.005);
  assert.equal(draftCost('eagle3', t), 0.02, 'a floor for launch overhead');
  assert.ok(Math.abs(draftCost('mtp', stepModel({ model: 'llama31-8b' }).model) - 1.5 / 32) < 1e-12, 'one layer of 32');
  assert.throws(() => draftCost('draft-model', t), /--draft-model/);
  assert.ok(draftCost('draft-model', t, stepModel({ model: 'llama31-8b' }).model) < 0.15);
  assert.throws(() => draftCost('magic', t), /unknown --method/);
});

test('recommendations: keep, change, try, disable', () => {
  const step = stepModel({ model: 'llama33-70b', gpu: 'H100', tp: 4, ctx: 512 });
  const keep = plan({ acceptance: [0.7, 0.3, 0.05], batch: 8, step, draft: 0.05, maxK: 3 });
  assert.equal(keep.action, 'change');
  assert.equal(keep.best.k, 2, 'the third position barely accepts and costs a draft step');
  assert.equal(plan({ acceptance: [0.7, 0.3], batch: 8, step, draft: 0.05, maxK: 2 }).action, 'keep');
  const tr = plan({ acceptance: [0.9, 0.85, 0.8], batch: 4, step, draft: 0.02 });
  assert.equal(tr.action, 'try'); assert.ok(tr.best.extrapolated); assert.match(tr.recommendation, /shadow or canary/);
  const off = plan({ acceptance: [0.8, 0.6, 0.45], batch: 512, step, draft: 0.02 });
  assert.equal(off.action, 'disable'); assert.match(off.recommendation, /every k is slower/); assert.match(off.loadNote, /k=1 wins below a batch of ~\d+/);
  assert.match(tr.loadNote, /stops paying above a batch of ~\d+/);
});

test('the CLI on two scrapes, one scrape, a selector, and --fail-on-change', () => {
  const two = cli(['--metrics', 'examples/spec-decode-before.prom', '--metrics', 'examples/spec-decode-after.prom', '--model', 'llama31-8b', '--json']);
  assert.equal(two.status, 0, two.stderr);
  const j = JSON.parse(two.stdout);
  assert.deepEqual(j.measured.acceptance.map(x => +x.toFixed(4)), [0.78, 0.58, 0.4113]);
  assert.equal(j.batch, 18); assert.equal(j.inputs.batchSource, 'measured');
  const one = JSON.parse(cli(['--metrics', 'examples/spec-decode-before.prom', '--select', 'model_name="llama-3.1-8b"', '--json']).stdout);
  assert.ok(Math.abs(one.measured.acceptance[0] - 93000 / 120000) < 1e-12);
  assert.equal(cli(['--metrics', 'examples/spec-decode-before.prom', '--select', 'model_name="other"']).status, 1, 'nothing matches');
  assert.equal(cli(['--accept', '0.8,0.6,0.45', '--max-k', '3', '--batch', '4', '--fail-on-change']).status, 0);
  assert.equal(cli(['--accept', '0.8,0.6,0.45', '--batch', '4', '--fail-on-change']).status, 3);
  assert.equal(cli(['--accept', '1.5']).status, 2);
  assert.equal(cli([]).status, 2);
  assert.equal(cli(['--accept', '0.8', '--method', 'magic']).status, 2);
  const txt = cli(['--accept', '0.8,0.6,0.45', '--batch', '8', '--method', 'ngram']).stdout;
  assert.match(txt, /prompt lookup[\s\S]*speedup[\s\S]*\* extrapolated/);
});

test('the CLI against a Prometheus API', async () => {
  const seen = [], auths = [];
  const srv = http.createServer((req, res) => {
    const q = new URL(req.url, 'http://x').searchParams.get('query'); seen.push(q); auths.push(req.headers.authorization || null);
    const result = q.includes('by (position)') ? [0, 1].map(p => ({ metric: { position: String(p) }, value: [0, String([700, 400][p])] }))
      : q.includes('num_drafts') ? [{ metric: {}, value: [0, '1000'] }] : [{ metric: {}, value: [0, '12'] }];
    res.end(JSON.stringify({ status: 'success', data: { resultType: 'vector', result } }));
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const p = spawn(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'spec-decode', '--prom', `http://127.0.0.1:${srv.address().port}`, '--select', 'model_name="m"', '--window', '30m', '--prom-token-env', 'LAB_PROM_TOKEN', '--json'],
      { env: Object.assign({}, process.env, { LAB_PROM_TOKEN: 'tok' }) });
    let out = ''; p.stdout.on('data', d => { out += d; });
    const code = await new Promise(r => p.on('close', r));
    assert.equal(code, 0, out);
    const j = JSON.parse(out);
    assert.deepEqual(j.measured.acceptance, [0.7, 0.4]);
    assert.equal(j.batch, 12);
    assert.ok(seen.every(q => q.includes('model_name="m"')) && seen.some(q => q.includes('[30m]')));
    assert.ok(auths.length === 3 && auths.every(a => a === 'Bearer tok'), 'the token goes on every query');
    const missing = cli(['--prom', `http://127.0.0.1:${srv.address().port}`, '--prom-token-env', 'NO_SUCH_VAR_SET']);
    assert.equal(missing.status, 2); assert.match(missing.stderr, /NO_SUCH_VAR_SET is not set/);
  } finally { srv.close(); }
});
