// The Parquet store (what the Docker and Helm installs run) with dedupe, which every import uses: records of every day
// are kept, not only the first day's. Found when `aiinfra up --demo` kept 137 of 7,302 training steps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ParquetStore, duckdbAvailable } from '../src/parquet-store.mjs';

const steps = (from, n, every) => Array.from({ length: n }, (_, i) => ({ t: from + i * every, job: 'j', rank: 0, step: i, n: 1, durS: 1 }));

test('a deduped append over several days keeps every record; again, it adds none', { skip: !duckdbAvailable() && 'needs @duckdb/node-api' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-pq-')), t0 = Date.UTC(2026, 11, 1) / 1000, recs = steps(t0, 700, 864); // 7 days
  let s = new ParquetStore(dir);
  assert.equal(s.append('step', recs, { dedupe: true }).written, 700);
  assert.deepEqual([s.summary().step.records, s.summary().step.days], [700, 7]);
  assert.deepEqual([s.append('step', recs, { dedupe: true })].map(r => [r.written, r.skipped]), [[0, 700]]);
  s.close();
  // a new process reads the hashes back from the files; days out of order, and one new day at the end
  s = new ParquetStore(dir);
  const more = [...recs.slice().reverse(), ...steps(t0 + 7 * 86400, 100, 60)];
  const r = s.append('step', more, { dedupe: true });
  assert.deepEqual([r.written, r.skipped], [100, 700]);
  assert.equal(s.summary().step.records, 800);
  assert.equal(s.query('step', { from: t0 + 86400, to: t0 + 2 * 86400 }).length, 100, 'a middle day is there');
  s.close();
});

test('what is already waiting in the buffer is kept when a deduped append flushes it', { skip: !duckdbAvailable() && 'needs @duckdb/node-api' }, () => {
  const s = new ParquetStore(fs.mkdtempSync(path.join(os.tmpdir(), 'fo-pq-'))), t0 = Date.UTC(2026, 11, 1) / 1000;
  s.append('step', steps(t0, 10, 60));
  s.append('step', steps(t0 + 86400, 10, 60), { dedupe: true });
  assert.equal(s.summary().step.records, 20);
  s.close();
});

test('repair receipt verifies three supplied days after a first-day-only historical import', { skip: !duckdbAvailable() && 'needs @duckdb/node-api' }, async () => {
  const { repairReceipt } = await import('../src/repair-receipt.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-repair-'));
  const s = new ParquetStore(path.join(dir, 'db')), t0 = Date.UTC(2026, 11, 1) / 1000;
  const recs = steps(t0, 3, 86400);
  const file = path.join(dir, 'raw.jsonl');
  fs.writeFileSync(file, recs.map(r => JSON.stringify(r)).join('\n'));
  s.append('step', recs.slice(0, 1), { dedupe: true });
  const fixed = repairReceipt(s, 'step', [file]);
  assert.deepEqual([fixed.written, fixed.verified, fixed.expected, fixed.suppliedCoverage], [2, 3, 3, 'verified']);
  assert.equal(fixed.days.length, 3);
  const again = repairReceipt(s, 'step', [file]);
  assert.deepEqual([again.written, again.verified, again.duplicates], [0, 3, 0]);
  const missing = repairReceipt(s, 'step', [file, path.join(dir, 'lost.jsonl')]);
  assert.equal(missing.suppliedCoverage, 'unknown');
  assert.equal(missing.historicalCompleteness, 'unknown');
  s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
