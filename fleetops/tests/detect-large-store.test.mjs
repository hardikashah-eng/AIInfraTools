// `rca detect` with no --to on a store with more than about 125,000 failed jobs used to throw "Maximum call stack size
// exceeded": detectJobFailures took the last bin from Math.max(...) over every failed job's time, and Node 22 throws
// above about 125,000 spread arguments (measured: see fleetops/tests/large-inputs.test.mjs). 200,000 failed jobs in a
// week is about 20 a minute, a busy batch cluster; the test builds them in-test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MemStore } from '../src/memstore.mjs';
import { DataStore } from '../src/store.mjs';
import * as D from '../src/detect.mjs';

const N = 200000, T0 = 1796083200, SPAN = 7 * 86400; // 2026-12-01T00:00:00Z, one week
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'fleetops.mjs');
const failed = () => Array.from({ length: N }, (_, i) => ({ t: T0 + Math.floor(i * SPAN / N), job: `j${i}`, status: 'failed', cause: 'app' }));

test('detectJobFailures with no `to` takes 200,000 failed jobs and finds what an explicit `to` at the last one finds', () => {
  const s = new MemStore(), jobs = failed();
  s.append('job', jobs);
  const open = D.detectJobFailures(s, { binS: 600, minFailures: 20 });
  const closed = D.detectJobFailures(s, { binS: 600, minFailures: 20, to: jobs[N - 1].t });
  assert.ok(open.length > 0);
  assert.deepEqual(open, closed);
});

test('seasonalBaseline with no `first` takes a map of 200,000 bins', () => {
  const binS = 60, values = new Map(Array.from({ length: N }, (_, i) => [T0 + i * binS, i % 7]));
  const bins = [T0 + (N - 1) * binS];
  assert.deepEqual(D.seasonalBaseline(values, bins, { binS }), D.seasonalBaseline(values, bins, { binS, first: T0 }));
});

test('`fleetops rca detect --json` with no --to runs on a store of 200,000 failed jobs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'detect-large-'));
  try {
    new DataStore(dir).append('job', failed());
    const r = spawnSync(process.execPath, [CLI, 'rca', 'detect', '--store', dir, '--json'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.ok(out.incidents.length > 0);
    assert.ok(out.incidents.every(i => i.symptom === 'job-failures'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
