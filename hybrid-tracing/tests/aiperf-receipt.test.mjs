import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { aiperfReceipt } from '../src/aiperf-receipt.mjs';

const cli = fileURLToPath(new URL('../../bin/aiinfra.mjs', import.meta.url));
const ids = session_num => ({ session_num, turn_index: 0 });
const ledger = length => JSON.stringify({ schemaVersion: 1, arrivals: Array.from({ length }, (_, i) => ({ ...ids(i), scheduledMs: i * 10 })) });
const record = (id, value, unit = 'ms', metadata = {}) => ({
  metadata: { ...ids(id), benchmark_phase: 'profiling', ...metadata },
  metrics: { time_to_first_token: { value, unit } },
});
const jsonl = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const sha256 = input => createHash('sha256').update(input).digest('hex');

test('AIPerf receipt uses offered rather than recorded turns as its denominator through aiinfra', t => {
  const dir = mkdtempSync(join(tmpdir(), 'aiperf-receipt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const schedule = ledger(100);
  const profile = jsonl(Array.from({ length: 90 }, (_, i) => i < 80 ? record(i, 200)
    : { ...record(i, 500), error: { code: 429, message: 'do not echo the export contents' } }));
  const arrivals = join(dir, 'arrivals.json'), input = join(dir, 'profile_export.jsonl');
  writeFileSync(arrivals, schedule);
  writeFileSync(input, profile);
  const args = [cli, 'hybrid', 'aiperf-receipt', '--arrivals', arrivals, '--input', input, '--slo-ms', '200'];
  const report = JSON.parse(execFileSync(process.execPath, [...args, '--json'], { encoding: 'utf8' }));
  assert.equal(report.confirmedAttainment, 0.8);
  assert.deepEqual(report.counts, { qualifying: 80, overTarget: 0, error: 10, unknown: 0, ambiguous: 0, absent: 10 });
  assert.deepEqual(report.sha256, { arrivals: sha256(schedule), profile: sha256(profile) });
  assert.deepEqual(report.placement, { status: 'withheld', reason: 'incomplete or ambiguous evidence' });
  const text = execFileSync(process.execPath, args, { encoding: 'utf8' });
  assert.match(text, /80\/100 offered turns/);
  assert.match(text, /80\.0% confirmed/);
  assert.doesNotMatch(text + JSON.stringify(report), /do not echo/);
  assert.equal(spawnSync(process.execPath, [cli, 'hybrid', 'aiperf-receipt']).status, 1);
});

test('AIPerf keeps cancellations, warmup, unmatched rows, ambiguous duplicates and unknowns separate', () => {
  const rows = [record(0, 201), record(1, 10, 's'), record(2, 10, 'ms', { was_cancelled: true }),
    record(3, 10), record(3, 99), record(0, 0, 'ms', { benchmark_phase: 'warmup' }),
    record(10, 1), record(4, 1, 'ms', { turn_index: 1 })];
  const r = aiperfReceipt(ledger(5), jsonl(rows), 200);
  assert.deepEqual(r.counts, { qualifying: 0, overTarget: 1, error: 1, unknown: 1, ambiguous: 1, absent: 1 });
  assert.equal(r.unmatched, 2);
  assert.equal(r.warmup, 1);
  assert.equal(r.coverage, 'incomplete');
  const complete = aiperfReceipt(ledger(1), jsonl([record(0, 1)]), 200);
  assert.equal(complete.coverage, 'complete');
  assert.match(complete.placement.reason, /single-run/);
});

test('AIPerf rejects invalid thresholds, ledgers and JSONL', () => {
  assert.throws(() => aiperfReceipt(ledger(1), '', 0), /positive/);
  assert.throws(() => aiperfReceipt(ledger(0), '', 100), /non-empty/);
  assert.throws(() => aiperfReceipt('{"schemaVersion":1,"arrivals":[{}]}', '', 100), /invalid or duplicate/);
  assert.throws(() => aiperfReceipt(ledger(1), '\nnot JSON', 100), /line 2/);
});

test('retry exercise runs actual path diagnosis without equating fallback with WAN failure', () => {
  const args = [cli, 'hybrid', 'retry-amplification'];
  const r = JSON.parse(execFileSync(process.execPath, [...args, '--json'], { encoding: 'utf8' }));
  assert.equal(r.evidenceClass, 'synthetic');
  assert.equal(r.logicalOutcomes, 1);
  assert.equal(r.attempts, 3);
  assert.equal(r.paths[0].attempts.filter(a => a.outcome === 'succeeded').length, 1);
  assert.equal(r.paths[0].failedAttemptMs, 700);
  assert.equal(r.paths[0].slo, 'missed');
  assert.equal(r.paths[0].diagnosis, 'unknown');
  assert.equal(r.wanCause, 'unknown');
  assert.match(execFileSync(process.execPath, args, { encoding: 'utf8' }), /1 logical outcome; 3 attempts\. WAN cause: unknown/);
});
