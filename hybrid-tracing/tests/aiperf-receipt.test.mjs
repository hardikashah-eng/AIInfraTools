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
const runId = 'test-run-aaaaaaaa';
const ledger = (length, run = runId) => JSON.stringify({ schemaVersion: 2, runId: run, phase: 'profiling', arrivals: Array.from({ length }, (_, i) => ({ ...ids(i), scheduledMs: i * 10 })) });
const record = (id, value, unit = 'ms', metadata = {}) => ({
  metadata: { ...ids(id), benchmark_phase: 'profiling', ...metadata },
  metrics: { time_to_first_token: { value, unit } },
});
const jsonl = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const sha256 = input => createHash('sha256').update(input).digest('hex');
const manifest = (schedule, profile, run = runId, phase = 'profiling') => JSON.stringify({
  schemaVersion: 1, runId: run, phase, arrivalsSha256: sha256(schedule), profileSha256: sha256(profile),
});

test('AIPerf receipt uses offered rather than recorded turns as its denominator through aiinfra', t => {
  const dir = mkdtempSync(join(tmpdir(), 'aiperf-receipt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const schedule = ledger(100);
  const profile = jsonl(Array.from({ length: 90 }, (_, i) => i < 80 ? record(i, 200)
    : { ...record(i, 500), error: { code: 429, message: 'do not echo the export contents' } }));
  const arrivals = join(dir, 'arrivals.json'), input = join(dir, 'profile_export.jsonl');
  writeFileSync(arrivals, schedule);
  writeFileSync(input, profile);
  const runManifest = join(dir, 'run-manifest.json');
  const evidence = manifest(schedule, profile);
  writeFileSync(runManifest, evidence);
  const args = [cli, 'hybrid', 'aiperf-receipt', '--arrivals', arrivals, '--input', input, '--slo-ms', '200', '--run-manifest', runManifest];
  const report = JSON.parse(execFileSync(process.execPath, [...args, '--json'], { encoding: 'utf8' }));
  assert.equal(report.confirmedAttainment, 0.8);
  assert.deepEqual(report.counts, { qualifying: 80, overTarget: 0, error: 10, unknown: 0, ambiguous: 0, absent: 10 });
  assert.equal(report.provenance, 'capture-bound');
  assert.deepEqual(report.sha256, { arrivals: sha256(schedule), profile: sha256(profile), runManifest: sha256(evidence) });
  assert.deepEqual(report.placement, { status: 'withheld', reason: 'incomplete or ambiguous evidence' });
  const text = execFileSync(process.execPath, args, { encoding: 'utf8' });
  assert.match(text, /80\/100 offered turns/);
  assert.match(text, /80\.0% confirmed/);
  assert.doesNotMatch(text + JSON.stringify(report), /do not echo/);
  const unverifiedArgs = args.slice(0, -2);
  const legacyText = execFileSync(process.execPath, unverifiedArgs, { encoding: 'utf8' });
  assert.match(legacyText, /No confirmed attainment/);
  assert.doesNotMatch(legacyText, /80.0%/);
  writeFileSync(input, jsonl(Array.from({ length: 100 }, (_, i) => record(i, 1))));
  const mismatch = spawnSync(process.execPath, [...args, '--json'], { encoding: 'utf8' });
  assert.equal(mismatch.status, 1);
  assert.equal(mismatch.stdout, '');
  assert.match(mismatch.stderr, /does not match/);
  assert.equal(spawnSync(process.execPath, [cli, 'hybrid', 'aiperf-receipt']).status, 1);
});

test('AIPerf keeps cancellations, warmup, unmatched rows, ambiguous duplicates and unknowns separate', () => {
  const rows = [record(0, 201), record(1, 10, 's'), record(2, 10, 'ms', { was_cancelled: true }),
    record(3, 10), record(3, 99), record(0, 0, 'ms', { benchmark_phase: 'warmup' }),
    record(10, 1), record(4, 1, 'ms', { turn_index: 1 })];
  const schedule = ledger(5), profile = jsonl(rows);
  const r = aiperfReceipt(schedule, profile, 200, manifest(schedule, profile));
  assert.deepEqual(r.counts, { qualifying: 0, overTarget: 1, error: 1, unknown: 1, ambiguous: 1, absent: 1 });
  assert.equal(r.unmatched, 2);
  assert.equal(r.warmup, 1);
  assert.equal(r.coverage, 'incomplete');
  const one = ledger(1), oneRow = jsonl([record(0, 1)]);
  const complete = aiperfReceipt(one, oneRow, 200, manifest(one, oneRow));
  assert.equal(complete.coverage, 'complete');
  assert.match(complete.placement.reason, /single-run/);
});

test('AIPerf withholds unbound rates and rejects same-ordinal profiles from another run', () => {
  const otherRun = 'test-run-bbbbbbbb';
  const schedule = ledger(2), otherSchedule = ledger(2, otherRun);
  const local = jsonl([record(0, 700), record(1, 700)]);
  const spillover = jsonl([record(0, 100), record(1, 100)]);
  assert.equal(aiperfReceipt(schedule, local, 500, manifest(schedule, local)).confirmedAttainment, 0);
  assert.equal(aiperfReceipt(otherSchedule, spillover, 500, manifest(otherSchedule, spillover, otherRun)).confirmedAttainment, 1);
  assert.throws(() => aiperfReceipt(schedule, spillover, 500, manifest(schedule, local)), /profile bytes/);
  assert.throws(() => aiperfReceipt(schedule, spillover, 500, manifest(otherSchedule, spillover, otherRun)), /run and phase/);
  assert.throws(() => aiperfReceipt(schedule, local, 500, manifest(schedule, local, runId, 'warmup')), /profiling run manifest/);
  const v1 = JSON.stringify({ schemaVersion: 1, arrivals: JSON.parse(schedule).arrivals });
  assert.throws(() => aiperfReceipt(v1, local, 500, manifest(v1, local)), /run and phase/);
  for (const ledgerBytes of [v1, schedule]) {
    const receipt = aiperfReceipt(ledgerBytes, spillover, 500);
    assert.equal(receipt.coverage, 'unverified');
    assert.equal(receipt.provenance, 'unverified');
    assert.equal(receipt.confirmedAttainment, null);
    assert.equal(receipt.placement.status, 'withheld');
  }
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
