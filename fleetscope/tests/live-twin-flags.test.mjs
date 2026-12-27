// live-twin's --now, --hours, --utc-offset and --days (tools/live-twin.mjs). A --now without a zone is UTC whatever the
// machine's time zone, as the --utc-offset clock (default 0) reads it; a value that cannot be used is a usage error
// (exit 2) that names the flag, not a crash, a misleading "not enough history" or a silent default.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TOOL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'live-twin.mjs');
const run = (args, tz = 'UTC') => spawnSync(process.execPath, [TOOL, '--sample', ...args], { encoding: 'utf8', env: { ...process.env, TZ: tz } });
// one hour ahead keeps each run near a second; the flags under test do not depend on it
const at = (args, tz) => { const r = run(['--hours', '1', ...args, '--json'], tz); assert.ok(r.status === 0 || r.status === 1, r.stderr); return JSON.parse(r.stdout); };

test('--now without a zone is UTC on a machine in any time zone, and the clock prints that hour', () => {
  const utc = Date.UTC(2026, 10, 17, 12) / 1000; // inside the sample week (2026-11-11 to 2026-11-18 UTC)
  for (const [tz, v] of [['UTC', '2026-11-17T12:00:00'], ['America/Los_Angeles', '2026-11-17T12:00:00'], ['Asia/Kolkata', '2026-11-17T12:00:00'],
    ['America/Los_Angeles', '2026-11-17T12:00'], ['America/Los_Angeles', '2026-11-17 12:00:00']]) {
    const j = at(['--now', v], tz);
    assert.equal(j.now, utc, `${v} with TZ=${tz}`);
    assert.equal(j.nowText, '12:00', `${v} with TZ=${tz}`);
  }
  // a zone that is given still counts, and so do epoch seconds and a bare date (midnight UTC, as before)
  assert.equal(at(['--now', '2026-11-17T12:00:00-08:00'], 'Asia/Kolkata').now, utc + 8 * 3600);
  assert.equal(at(['--now', String(utc)], 'America/Los_Angeles').now, utc);
  assert.equal(at(['--now', '2026-11-17'], 'America/Los_Angeles').now, Date.UTC(2026, 10, 17) / 1000);
  // the clock still moves with --utc-offset, and a half-hour offset is fine
  assert.equal(at(['--now', '2026-11-17T12:00:00', '--utc-offset', '5.5'], 'America/Los_Angeles').nowText, '17:30');
});

test('a value that cannot be used is exit 2 naming the flag', () => {
  for (const [args, flag] of [
    [['--now', 'yesterday-ish'], '--now'], [['--now'], '--now'],
    [['--hours', 'abc'], '--hours'], [['--hours', '0'], '--hours'], [['--hours', '-2'], '--hours'], [['--hours'], '--hours'],
    [['--utc-offset', 'PST'], '--utc-offset'], [['--utc-offset', '15'], '--utc-offset'], [['--utc-offset', ''], '--utc-offset'],
    [['--days', 'abc'], '--days'], [['--days', '0'], '--days'],
  ]) {
    const r = run(args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.ok(r.stderr.startsWith(`live-twin: ${flag} `), `${args.join(' ')}: ${r.stderr}`);
    assert.equal(r.stdout, '', `${args.join(' ')} prints no forecast`);
  }
});

test('values that worked before still work: fractional hours, -12 and 14 as offsets', () => {
  assert.equal(at(['--hours', '1.5']).hours, 1.5);
  assert.equal(at(['--now', '2026-11-17T12:00:00Z', '--utc-offset', '-12']).nowText, '0:00');
  assert.equal(at(['--now', '2026-11-17T12:00:00Z', '--utc-offset', '14']).nowText, '2:00');
});
