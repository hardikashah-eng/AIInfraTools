// DEGRADATIONS and DRIVERS: the statistics against hand-computed values, and the two stages in the language (parse,
// tree, format, engine) with the checks that keep them honest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DataStore } from '../src/store.mjs';
import { loadExample, EXAMPLE_T0 as T0 } from '../src/query/example.mjs';
import * as A from '../src/query/analyze.mjs';
import { parse, format, checkTree } from '../src/query/parse.mjs';
import { run } from '../src/query/engine.mjs';

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);
const pts = vs => vs.map((v, i) => ({ t: 1000 + 60 * i, v, w: 60 }));

test('median, MAD threshold and the relative rule when MAD is 0', () => {
  assert.equal(A.median([3, 1, 2]), 2); assert.equal(A.median([4, 1, 3, 2]), 2.5); assert.equal(A.median([]), null);
  // [1..6, 20]: median 4, |x − 4| = [3,2,1,0,1,2,16] → MAD 2 → spread 2.9652; k = 3 → threshold 12.8956
  const t = A.thresholdOf([1, 2, 3, 4, 5, 6, 20]);
  assert.equal(t.baseline, 4); close(t.spread, 2 * 1.4826); close(t.threshold, 4 + 3 * 2 * 1.4826);
  // most windows identical: MAD 0, so above 1.5 × the median
  const z = A.thresholdOf([1, 1, 1, 1, 1, 1, 10]);
  assert.deepEqual([z.baseline, z.spread, z.threshold], [1, 0, 1.5]); assert.match(z.rule, /MAD is 0/);
  assert.equal(A.thresholdOf([0, 0, 0, 0, 0, 0]).threshold, 0);
});

test('episodes: neighbouring degraded windows merge; start is the first window\'s start; fewer than 6 points is not enough', () => {
  const d = A.findDegradations(pts([1, 1, 1, 9, 9, 1, 1, 1, 8, 1]));
  assert.equal(d.enough, true);
  assert.deepEqual(d.episodes.map(e => [e.start, e.end, e.windows, e.peak, e.peakAt, e.baseline, e.peakRatio]), [[1000 + 180 - 60, 1000 + 240, 2, 9, 1180, 1, 9], [1000 + 480 - 60, 1480, 1, 8, 1480, 1, 8]]);
  const few = A.findDegradations(pts([1, 1, 9, 1, 1]));
  assert.deepEqual([few.enough, few.episodes.length], [false, 0]);
  // without a window length, start is the first degraded window's t
  assert.equal(A.findDegradations([1, 1, 1, 1, 1, 7].map((v, i) => ({ t: i, v }))).episodes[0].start, 5);
  assert.equal(A.findDegradations(pts([2, 2, 2, 2, 2, 2])).episodes.length, 0, 'a flat series never degrades');
});

test('Spearman with ties, constant sides, and the verdicts', () => {
  assert.deepEqual(A.ranks([10, 20, 20, 30]), [1, 2.5, 2.5, 4]);
  // ranks x [1,2.5,2.5,4], y [1,2,3,4]: sxy 4.5, sxx 4.5, syy 5 → 4.5 / √22.5
  close(A.spearman([1, 2, 2, 3], [1, 2, 3, 4]), 4.5 / Math.sqrt(22.5));
  assert.equal(A.spearman([1, 2, 3], [3, 2, 1]), -1);
  assert.equal(A.spearman([1, 2, 3], [5, 5, 5]), null);
  assert.equal(A.verdictOf({ n: 5, coverage: 1, rho: 0.9, lift: 2 }), 'not enough data');
  assert.equal(A.verdictOf({ n: 10, coverage: 0.4, rho: 0.9, lift: 2 }), 'not enough data');
  assert.equal(A.verdictOf({ n: 10, coverage: 1, rho: 0.7, lift: 1.5 }), 'moves with it');
  assert.equal(A.verdictOf({ n: 10, coverage: 1, rho: 0.7, lift: 1.1 }), 'weak');
  assert.equal(A.verdictOf({ n: 10, coverage: 1, rho: 0.7, lift: null }), 'moves with it', 'no degraded windows: the correlation alone');
  assert.equal(A.verdictOf({ n: 10, coverage: 1, rho: -0.8, lift: 0.5 }), 'moves against it');
  assert.equal(A.verdictOf({ n: 10, coverage: 1, rho: 0.1, lift: 1.05 }), 'no relation');
  assert.equal(A.verdictOf({ n: 10, coverage: 1, rho: null, lift: 1, constant: true }), 'no relation');
});

test('driverStats: lift in degraded windows, coverage, a constant driver, a flat metric', () => {
  const rows = [1, 1, 1, 1, 1, 1, 6, 7].map((v, i) => ({ t: i, v, d: { load: [10, 11, 10, 12, 11, 10, 30, 32][i], flat: 5, half: i % 2 ? 1 : null } }));
  const s = A.driverStats(rows, ['load', 'flat', 'half']);
  assert.equal(s.degraded, 2);
  const load = s.drivers.find(d => d.driver === 'load'), flat = s.drivers.find(d => d.driver === 'flat'), half = s.drivers.find(d => d.driver === 'half');
  assert.equal(load.meanDegraded, 31); close(load.meanBaseline, 64 / 6, 1e-6); close(load.lift, 31 / (64 / 6), 1e-4);
  assert.equal(load.verdict, 'moves with it');
  assert.deepEqual([flat.constant, flat.verdict], [true, 'no relation']);
  assert.deepEqual([half.n, half.coverage, half.verdict, half.reason], [4, 0.5, 'not enough data', 'too few windows']);
  const still = A.driverStats([1, 2, 3, 4, 5, 6].map(i => ({ t: i, v: 2, d: { x: i } })), ['x']);
  assert.deepEqual([still.drivers[0].verdict, still.drivers[0].reason], ['not enough data', 'the metric did not change']);
});

const store = new DataStore(fs.mkdtempSync(path.join(os.tmpdir(), 'fq-an-')));
loadExample(store);
const q = text => run(store, parse(text));

test('the stages in the language: text, tree and back', () => {
  const t = parse('FROM serving | SINCE 1d | DEGRADATIONS ttftP99 BY pool THRESHOLD 2.5 | SORT start');
  assert.deepEqual(t.stages[1], { degradations: { metric: 'ttftP99', by: 'pool', threshold: 2.5 } });
  assert.equal(format(t), 'FROM serving\n| SINCE 1d\n| DEGRADATIONS ttftP99 BY pool THRESHOLD 2.5\n| SORT start');
  const d = parse('FROM serving | drivers ttftP99 from running, islMean threshold 4 by pool');
  assert.deepEqual(d.stages[0], { drivers: { metric: 'ttftP99', from: ['running', 'islMean'], threshold: 4, by: 'pool' } });
  assert.deepEqual(parse(format(d)), d);
  assert.deepEqual(checkTree({ from: 'serving', stages: [{ drivers: { metric: 'ttftP99', from: ['running'] } }] }).stages[0], { drivers: { metric: 'ttftP99', from: ['running'] } });
  assert.throws(() => parse('FROM serving | DEGRADATIONS ttftP99 THRESHOLD x'), /THRESHOLD takes a number/);
  assert.throws(() => parse('FROM serving | DRIVERS ttftP99 running'), /expected FROM/);
  assert.throws(() => checkTree({ from: 'serving', stages: [{ drivers: { metric: 'ttftP99', from: ['running', 'running'] } }] }), /listed twice/);
  assert.throws(() => checkTree({ from: 'serving', stages: [{ drivers: { metric: 'ttftP99', from: ['ttftP99'] } }] }), /is the metric/);
  assert.throws(() => checkTree({ from: 'serving', stages: [{ degradations: { metric: 'ttftP99', threshold: 0 } }] }), /threshold is a number/);
  assert.throws(() => checkTree({ from: 'serving', stages: [{ degradations: { metric: 'ttftP99', extra: 1 } }] }), /unknown key "extra"/);
  assert.throws(() => checkTree({ from: 'serving', stages: [{ degradations: { metric: '__proto__' } }] }), /not allowed/);
});

test('DEGRADATIONS and DRIVERS on the demo fleet', () => {
  const e = q('FROM serving | SINCE 1d | DEGRADATIONS ttftP99 BY pool | SORT start');
  assert.equal(e.grain, 'one row per degradation episode of ttftP99 per pool');
  assert.deepEqual(e.rows.map(r => [r.pool, r.start - T0, r.end - T0, r.windows, r.peak]), [['chat-70b', 2700, 3900, 4, 3.8], ['chat-eu', 5100, 6600, 5, 2.73], ['docs-us', 7500, 9000, 5, 2.85]]);
  const col = n => e.columns.find(c => c.name === n);
  assert.deepEqual([col('start').time, col('peak').unit, col('peakRatio').unit], [true, 's', '× baseline']);
  assert.match(e.notes[0], /median over the window, spread = MAD × 1\.4826/);
  const d = q('FROM serving | SINCE 1d | WHERE region = "us-west" | DRIVERS ttftP99 FROM running, islMean BY pool');
  const v = (pool, f) => d.rows.find(r => r.pool === pool && r.driver === f);
  assert.deepEqual([v('docs-us', 'islMean').verdict, v('docs-us', 'running').verdict, v('chat-70b', 'running').reason], ['moves with it', 'no relation', 'no values']);
  assert.match(d.notes[0], /Correlation, not cause/);
  assert.ok(d.rows.every(r => r.pool !== 'chat-eu'), 'WHERE applies before DRIVERS');
  // one window per row, before any summary; never after a FOLLOW that fans out; numbers only; no running totals
  assert.throws(() => q('FROM serving | SUMMARIZE n = count() BY pool | DEGRADATIONS n'), /before SUMMARIZE and SELECT/);
  assert.throws(() => q('FROM placement | FOLLOW gpus AS g | DRIVERS g.tempC FROM g.powerW'), /after FOLLOW gpus/);
  assert.throws(() => q('FROM serving | DEGRADATIONS pool'), /pool is a string, not a number/);
  assert.throws(() => q('FROM device | DEGRADATIONS eccDbeTotal BY node'), /cumulative counter/);
  assert.throws(() => q('FROM serving | DRIVERS ttftP99 FROM t'), /a time, not a number/);
  // too few windows is said, not hidden
  const few = q('FROM serving | SINCE 20m | DEGRADATIONS ttftP99 BY pool');
  assert.deepEqual(few.rows, []); assert.ok(few.warnings.some(w => /fewer than 6: not enough to tell a degradation from noise/.test(w)));
  // after the stage, rows are flat: WHERE, SORT and LIMIT work on its columns
  assert.deepEqual(q('FROM serving | SINCE 1d | DRIVERS ttftP99 FROM running BY pool | WHERE verdict = "moves with it" | SELECT pool').rows, [{ pool: 'chat-eu' }]);
});
