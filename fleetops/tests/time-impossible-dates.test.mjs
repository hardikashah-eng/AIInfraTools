// toEpoch (src/adapters/time.mjs), the one time reader behind every fleetops --at/--from/--to/--now flag and the
// adapters' row timestamps: an impossible date or clock is "can't read" (null), so each caller's existing handling
// applies. Before: Date.UTC and Date.parse rolled it over into a real time with no error, so `logs --from 2026-13-45`
// read 2027-02-14 and showed an empty window with exit 0, and `query run --at 2026-02-30` ran at 2026-03-02.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { toEpoch } from '../src/adapters/time.mjs';
import { openStore } from '../src/store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });

test('impossible dates and clocks are null, in every shape the reader takes', () => {
  for (const s of [
    '2026-13-45T00:00:00Z', '2026-13-01 00:00:00', '2026-00-10T00:00:00Z', // month out of range
    '2026-02-30T00:00:00Z', '2026-02-29 12:00:00', '2026-04-31T00:00:00Z', '1900-02-29T00:00:00Z', // no such day
    '2026-02-30', '2026-02-30T10:00Z', '2026-06-31T10:00:00.5+02:00', // the Date.parse path (date only, no seconds)
    '2026-01-01 25:00:00', '2026-01-01T24:00:01Z', '2026-01-01T23:60:00Z', '2026-01-01T23:59:60Z', // clock
    '2026-12-09T03:00:00+25:00', '2026-12-09T03:00:00-05:75', // zone offset
    '2026-12-09 03:00:00 CET', // a letter zone it doesn't know: was NaN
  ]) assert.equal(toEpoch(s), null, s);
  assert.equal(toEpoch('2026-02-30 00:00:00', { tz: 'pacific' }), null);
});

test('real edge dates still read as before', () => {
  assert.equal(toEpoch('2024-02-29'), Date.UTC(2024, 1, 29) / 1000, 'leap day');
  assert.equal(toEpoch('2000-02-29T00:00:00Z'), Date.UTC(2000, 1, 29) / 1000, '400-year leap day');
  assert.equal(toEpoch('2026-12-31T23:59:59Z'), Date.UTC(2026, 11, 31, 23, 59, 59) / 1000);
  assert.equal(toEpoch('2026-01-01T24:00:00Z'), Date.UTC(2026, 0, 2) / 1000, '24:00:00 is the end of the day, as Date.parse reads it');
  assert.equal(toEpoch('2026-12-09T03:00:00+05:30'), Date.UTC(2026, 11, 8, 21, 30) / 1000);
  assert.equal(toEpoch('2026-12-09T03:00:00.250Z'), Date.UTC(2026, 11, 9, 3) / 1000 + 0.25);
  assert.equal(toEpoch('2017-11-08 00:00:00 PST'), Date.UTC(2017, 10, 8, 8) / 1000);
  assert.equal(toEpoch('2026-06-30T10:00Z'), Date.UTC(2026, 5, 30, 10) / 1000, 'Date.parse path');
  assert.equal(toEpoch('1796785200'), 1796785200);
});

test('fleetops logs --from/--to/--around with an impossible date is exit 2 naming it, not an empty window', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-time-')), log = path.join(dir, 'kern.log');
  fs.writeFileSync(log, '2026-12-09T03:00:00Z gpu-a17 kernel: NVRM: Xid (PCI:0000:3b:00): 79, GPU has fallen off the bus\n');
  for (const [k, v] of [['from', '2026-13-45'], ['to', '2026-02-30'], ['around', '2026-12-09T25:00:00Z']]) {
    const r = run(['logs', '--files', log, `--${k}`, v]);
    assert.equal(r.status, 2, `--${k} ${v}: ${r.stdout}${r.stderr}`);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, new RegExp(`^fleetops logs: --${k} takes a time .*\\(got "${v}"\\)$`, 'm'));
  }
  const ok = run(['logs', '--files', log, '--from', '2026-12-09', '--json']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).logs.events.length, 1, 'a real date still reads');
});

test('fleetops query run --at with an impossible date is refused, not run on a rolled-over clock', async () => {
  const s = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fo-time-q-')), 's');
  await openStore(s);
  const r = run(['query', 'run', '--store', s, '--tree', '{"from":"log"}', '--at', '2026-02-30']);
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /--at takes a time: .*\(got 2026-02-30\)/);
  const ok = run(['query', 'run', '--store', s, '--tree', '{"from":"log"}', '--at', '2026-03-02']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /clock 2026-03-02T00:00:00Z \(--at\)/);
});
