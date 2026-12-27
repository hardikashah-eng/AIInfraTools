// A commitment with its own from/to is measured against the work inside that period only: work before it starts or
// after it ends ran outside the commitment and doesn't fill it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ledger } from '../src/ledger.mjs';
import { insights } from '../src/insights.mjs';

const D = 86400, H = 3600;
const job = (id, start, end, gpus = 8) => ({ id, start, end, gpus, gpuType: 'H100', provider: 'neocloud', status: 'succeeded', team: 't', user: 'u', useCase: 'training' });
const commitment = (from, to, gpus = 8) => ({ provider: 'neocloud', gpuType: 'H100', gpus, rate: 2, from, to });
const run = (recs, commitments) => insights(ledger(recs, { from: 0, to: 30 * D, prices: { gpus: { H100: { neocloud: 2 } }, commitments } }))
  .filter(x => x.kind === 'commitment');

test('work before a commitment starts does not fill it', () => {
  // 8 H100s busy on days 0-15; the 8-GPU commitment runs days 15-30 and nothing ran on it
  const [c, ...rest] = run([job('a', 0, 15 * D)], [commitment(15 * D, 30 * D)]);
  assert.equal(rest.length, 0);
  assert.ok(c, 'an unused commitment is reported');
  assert.match(c.title, /commitment 0% used/);
  assert.equal(c.savings.gpuHMonth, 8 * 15 * 24);
});

test('a run that spans the commitment start counts only its part inside the period', () => {
  // 8 GPUs on days 10-20 against a commitment on days 15-30: 5 of 15 days used (33%)
  const [c] = run([job('a', 10 * D, 20 * D)], [commitment(15 * D, 30 * D)]);
  assert.match(c.title, /commitment 33% used/);
  assert.equal(c.savings.gpuHMonth, 8 * 10 * 24);
});

test('two commitments in turn are each measured against their own period', () => {
  // fully used on days 0-15, idle on days 15-30: only the second commitment is under-used
  const out = run([job('a', 0, 15 * D)], [commitment(0, 15 * D), commitment(15 * D, 30 * D)]);
  assert.equal(out.length, 1);
  assert.match(out[0].evidence, new RegExp(`0\\.0 of ${(8 * 15 * D / H).toLocaleString('en-US')} GPU-h used`));
});

test('a commitment with no period still counts all the work in the window', () => {
  assert.equal(run([job('a', 0, 30 * D)], [commitment()]).length, 0);
  const [c] = run([job('a', 0, 15 * D)], [commitment()]);
  assert.match(c.title, /commitment 50% used/);
});
