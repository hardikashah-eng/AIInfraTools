// fleetops memtier: a --from/--to time, a --window duration or a --full-at/--near-at threshold that cannot be used is a
// usage error (exit 2, nothing on stdout), not a wrong report with exit 0. Before: --window 2days or 90min (not a
// duration dur() reads) made the window start NaN, so the store gave back every record it holds and a tier last seen a
// week earlier was reported FULL as if now; --from junk fell back to the default hour without a word; --full-at 5% read
// as NaN (no tier full on headroom) and --full-at 5 or a bare --full-at judged every tier full.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openStore } from '../src/store.mjs';
import { memtierFlagError } from '../tools/cmd/memtier.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const T = Date.parse('2026-12-08T18:00:00Z') / 1000, GB = 2 ** 30, DAY = 86400;
const run = a => spawnSync(process.execPath, [CLI, 'memtier', ...a], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });

// a DRAM tier seen now with 10% free, and a CXL pool last seen a week ago, 1% free
async function store() {
  const s = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fo-memtier-flags-')), 's'), st = await openStore(s);
  st.append('memtier', [
    { t: T, server: 'kv-now', tier: 'dram', capacityBytes: 100 * GB, usedBytes: 90 * GB },
    { t: T - 7 * DAY, server: 'kv-old', tier: 'cxl', capacityBytes: 100 * GB, usedBytes: 99 * GB },
  ]);
  return s;
}
const TO = ['--to', '2026-12-08T18:30:00Z'];

test('unusable window, time and threshold values are exit 2 with the flag named, and nothing on stdout', async () => {
  const s = await store();
  for (const [flags, re] of [
    [['--window', '2days'], /^fleetops memtier: --window takes a duration above 0 such as 90s, 30m, 6h or 2d \(got "2days"\)$/m],
    [['--window', '90min'], /--window takes a duration .*\(got "90min"\)/],
    [['--window', '0'], /--window takes a duration above 0/],
    [['--window'], /--window takes a duration .*\(no value\)/],
    [['--from', 'yesterday'], /^fleetops memtier: --from takes a time such as 2026-12-09T03:00:00Z, a date or epoch seconds \(got "yesterday"\)$/m],
    [['--to', 'soon'], /--to takes a time .*\(got "soon"\)/],
    [['--full-at', '5%'], /^fleetops memtier: --full-at takes a fraction of capacity free from 0 to 1, such as 0.05 for 5% \(got "5%"\)$/m],
    [['--full-at', '5'], /--full-at takes a fraction .*\(got "5"\)/],
    [['--full-at'], /--full-at takes a fraction .*\(no value\)/],
    [['--near-at', 'abc'], /--near-at takes a fraction .*\(got "abc"\)/],
    [['--near-at', '-0.1'], /--near-at takes a fraction .*\(got "-0.1"\)/],
  ]) {
    const r = run(['--store', s, ...TO, ...flags]);
    assert.equal(r.status, 2, `${flags.join(' ')}: ${r.stdout}`);
    assert.match(r.stderr, re, flags.join(' '));
    assert.equal(r.stdout, '', `${flags.join(' ')}: nothing on stdout`);
  }
  const j = run(['--store', s, ...TO, '--window', '2days', '--json']);
  assert.equal(j.status, 2);
  assert.match(JSON.parse(j.stdout).error, /--window takes a duration/);
});

test('good values still report: the window keeps the week-old tier out, and the thresholds move the verdict', async () => {
  const s = await store();
  const day = run(['--store', s, ...TO, '--window', '1d']);
  assert.equal(day.status, 0, day.stderr);
  assert.match(day.stdout, /^KV-cache memory tiers 2026-12-07T18:30:00Z → 2026-12-08T18:30:00Z: 1 near-full\n/);
  assert.doesNotMatch(day.stdout, /kv-old/, 'a tier last seen a week ago is not in a 1-day window');
  const week = run(['--store', s, ...TO, '--window', '8d']);
  assert.match(week.stdout, /FULL {6}kv-old \(cxl\)/);
  // 10% free: full at 0.2, ok at 0 / 0 (headroom only), and the default 0.05 / 0.15 calls it near-full
  assert.match(run(['--store', s, ...TO, '--full-at', '0.2']).stdout, /: 1 full\n/);
  assert.match(run(['--store', s, ...TO, '--full-at', '0', '--near-at', '0']).stdout, /: 1 ok\n/);
  assert.match(run(['--store', s, ...TO, '--full-at', '1']).stdout, /: 1 full\n/);
});

test('memtierFlagError: nothing to say when the flags are absent or usable', () => {
  assert.equal(memtierFlagError({}), null);
  assert.equal(memtierFlagError({ window: '6h', from: '2026-12-08', to: '1796754600', 'full-at': '0.05', 'near-at': '0.15' }), null);
  assert.match(memtierFlagError({ 'near-at': '1.5' }), /--near-at takes a fraction .*\(got "1.5"\)/);
});
