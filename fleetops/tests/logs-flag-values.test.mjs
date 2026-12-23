// fleetops logs: a --from/--to/--around time, a --since/--window duration or a --limit count that cannot be used is a
// usage error (exit 2, nothing on stdout), not a wrong view with exit 0. Before: --since abc and --window abc widened
// the window to every event, --around junk moved it to 1970 ("nothing in the window"), and --limit -3 dropped the 3
// oldest events (the first hard event of the story with them) instead of keeping the newest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openStore } from '../src/store.mjs';
import { logsFlagError } from '../tools/cmd/logs.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const T = Date.parse('2026-12-09T03:00:00Z') / 1000;
const run = a => spawnSync(process.execPath, [CLI, 'logs', ...a], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });

// five events on one node, ten minutes apart: the first is the hard one the story starts from
async function store() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-logs-flags-')), s = path.join(dir, 's'), st = await openStore(s);
  st.append('log', [
    { t: T, node: 'gpu-a17', code: 'xid79', class: 'bus', severity: 'hard', msg: 'GPU has fallen off the bus', source: 'kernel' },
    ...[1, 2, 3, 4].map(i => ({ t: T + i * 600, node: 'gpu-a17', code: `back_off_${i}`, class: 'app', severity: 'soft', msg: 'Back-off restarting failed container', source: 'kubernetes-events' })),
  ]);
  return s;
}

test('unusable window and --limit values are exit 2 with the flag named, and nothing on stdout', async () => {
  const s = await store();
  for (const [flags, re] of [
    [['--limit', '-3'], /^fleetops logs: --limit takes a whole number of events, 1 or more \(got "-3"\)$/m],
    [['--limit', '0'], /--limit takes a whole number/],
    [['--limit', 'abc'], /--limit takes a whole number/],
    [['--limit', '2.5'], /--limit takes a whole number/],
    [['--limit'], /--limit takes a whole number of events, 1 or more \(no value\)/],
    [['--since', 'abc'], /^fleetops logs: --since takes a duration such as 90s, 30m, 6h or 2d \(got "abc"\)$/m],
    [['--since'], /--since takes a duration .*\(no value\)/],
    [['--around', '2026-12-09T03:00:00Z', '--window', 'abc'], /--window takes a duration/],
    [['--around', 'junk'], /^fleetops logs: --around takes a time such as 2026-12-09T03:00:00Z, a date or epoch seconds \(got "junk"\)$/m],
    [['--around'], /--around takes a time .*\(no value\)/],
    [['--from', 'yesterday-ish'], /--from takes a time/],
    [['--to', 'soon'], /--to takes a time/],
  ]) {
    const r = run(['--store', s, ...flags]);
    assert.equal(r.status, 2, `${flags.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, re, flags.join(' '));
    assert.equal(r.stdout, '', flags.join(' '));
  }
  const j = run(['--store', s, '--limit', '-3', '--json']);
  assert.equal(j.status, 2);
  assert.match(JSON.parse(j.stdout).error, /^fleetops logs: --limit takes a whole number/);
});

test('usable values still work: --limit keeps the newest, the window flags still narrow', async () => {
  const s = await store();
  const all = run(['--store', s]);
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /First: 2026-12-09T03:00:00Z xid79 on gpu-a17/);
  const two = run(['--store', s, '--limit', '2', '--json']);
  assert.equal(two.status, 0, two.stderr);
  assert.deepEqual(JSON.parse(two.stdout).logs.events.map(e => e.code), ['back_off_3', 'back_off_4']);
  const around = run(['--store', s, '--around', '2026-12-09T03:20Z', '--window', '5m', '--json']);
  assert.equal(around.status, 0, around.stderr);
  assert.deepEqual(JSON.parse(around.stdout).logs.events.map(e => e.code), ['back_off_2']);
  const since = run(['--store', s, '--to', '2026-12-09T03:40:00Z', '--since', '15m', '--json']);
  assert.equal(since.status, 0, since.stderr);
  assert.deepEqual(JSON.parse(since.stdout).logs.events.map(e => e.code), ['back_off_3', 'back_off_4']);
  const from = run(['--store', s, '--from', String(T + 1500), '--json']);
  assert.deepEqual(JSON.parse(from.stdout).logs.events.map(e => e.code), ['back_off_3', 'back_off_4']);
});

test('logsFlagError accepts what the docs show and nothing it cannot use', () => {
  assert.equal(logsFlagError({ around: '2026-12-09T03:00Z', window: '1h', limit: '50' }), null);
  assert.equal(logsFlagError({ from: '2026-12-01', to: '2026-12-09T03:00:00Z', since: '24h' }), null);
  assert.equal(logsFlagError({}), null);
  assert.match(logsFlagError({ limit: '-1' }), /--limit/);
  assert.match(logsFlagError({ window: '-5m' }), /--window/);
});
