import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeKv } from '../src/path-kv.mjs';

const opts = { sloMs: 150, minPairs: 1 };
const pair = (pairId = 'p1', cohort = 'chat-2k') => [
  { cohort, pairId, strategy: 'colocate', outcome: 'success', ttftMs: 80, costUsd: 4 },
  { cohort, pairId, strategy: 'move', outcome: 'success', ttftMs: 100, costUsd: 2, transferMs: 55, transferBytes: 2048, transferOutcome: 'hit', recomputed: false },
  { cohort, pairId, strategy: 'recompute', outcome: 'success', ttftMs: 120, costUsd: 3, recomputed: true },
];

test('KV: compares cost among SLO-eligible strategies and exposes transfer evidence', () => {
  const [report] = analyzeKv(pair(), opts).cohorts;
  assert.equal(report.recommendation, 'move');
  assert.deepEqual(report.notes, []);
  assert.equal(report.strategies.colocate.transfer.observedBytes, null);
  assert.equal(report.strategies.move.p99SuccessfulTtftMs, 100);
  assert.equal(report.strategies.move.costPerSloRequestUsd, 2);
  assert.deepEqual(report.strategies.move.transfer, {
    timeSamples: 1, p99Ms: 55, byteSamples: 1, observedBytes: 2048,
    outcomes: { hit: 1, miss: 0, timeout: 0, error: 0, unknown: 0 }, recomputeSamples: 1, recomputed: 0,
  });
  assert.equal(report.strategies.recompute.transfer.recomputed, 1);
});

test('KV: charges failed attempts, does not include them in successful TTFT, and rejects slow cheap arms', () => {
  const rows = [...pair(), ...pair('p2')];
  Object.assign(rows[4], { outcome: 'failed', ttftMs: 0, costUsd: 1, transferMs: undefined, transferOutcome: 'timeout', recomputed: true });
  rows[5].ttftMs = 175;
  let [report] = analyzeKv(rows, opts).cohorts;
  assert.equal(report.recommendation, 'colocate');
  assert.equal(report.strategies.move.p99SuccessfulTtftMs, 100);
  assert.equal(report.strategies.move.sloAttainment, 0.5);
  assert.equal(report.strategies.move.costPerSloRequestUsd, 3);
  assert.equal(report.strategies.move.transfer.outcomes.timeout, 1);
  assert.equal(report.strategies.recompute.p99SuccessfulTtftMs, 175);
  [report] = analyzeKv(rows, { ...opts, minSloRate: 0.5 }).cohorts;
  assert.equal(report.recommendation, 'move');
});

test('KV: keeps cohorts separate, does not silently discard malformed pairs, and enforces sample floor', () => {
  const rows = [...pair(), ...pair('p2').slice(0, 2), ...pair('p3'), ...pair('p3').slice(0, 1), ...pair('p1', 'coding-8k')];
  const [chat, coding] = analyzeKv(rows, { sloMs: 150 }).cohorts;
  assert.equal(chat.matchedPairs, 1);
  assert.equal(chat.incompletePairs, 1);
  assert.equal(chat.duplicatePairs, 1);
  assert.equal(chat.recommendation, null);
  assert.deepEqual(chat.notes, ['incomplete_or_duplicate_pairs', 'insufficient_matched_pairs']);
  assert.deepEqual(coding.notes, ['insufficient_matched_pairs']);
  assert.equal(analyzeKv(pair().slice(0, 1), opts).cohorts[0].strategies.move.sloAttainment, null);
  assert.deepEqual(analyzeKv([], opts).cohorts, []);
});

test('KV: missing economics or outcome evidence prevents a recommendation', () => {
  const rows = pair();
  delete rows[0].costUsd;
  delete rows[1].ttftMs;
  rows[2].outcome = 'unknown';
  const [report] = analyzeKv(rows, opts).cohorts;
  assert.equal(report.recommendation, null);
  assert.deepEqual(report.notes, ['missing_outcome_or_successful_ttft', 'missing_or_invalid_cost']);
  assert.equal(report.strategies.move.missingSuccessfulTtft, 1);
  assert.equal(report.strategies.move.p99SuccessfulTtftMs, null);
  assert.equal(report.strategies.colocate.costPerSloRequestUsd, null);
});

test('KV: reports no eligible strategy rather than choosing the cheapest failure', () => {
  const rows = pair();
  rows[0].ttftMs = 800;
  rows[1].outcome = 'failed';
  rows[2].ttftMs = 800;
  const [report] = analyzeKv(rows, opts).cohorts;
  assert.equal(report.recommendation, null);
  assert.deepEqual(report.notes, ['no_strategy_meets_slo']);
  assert.equal(report.strategies.move.costPerSloRequestUsd, null);
});

test('KV: ties on cost prefer lower p99, zero costs are valid, and inputs are validated', () => {
  const rows = pair();
  for (const r of rows) r.costUsd = 0;
  assert.equal(analyzeKv(rows, opts).cohorts[0].recommendation, 'colocate');
  assert.throws(() => analyzeKv(null, opts), /array/);
  assert.throws(() => analyzeKv(rows), /sloMs/);
  assert.throws(() => analyzeKv(rows, { ...opts, minPairs: 0 }), /minPairs/);
  assert.throws(() => analyzeKv(rows, { ...opts, minSloRate: 0 }), /minSloRate/);
  assert.throws(() => analyzeKv([{}], opts), /valid strategy/);
});
