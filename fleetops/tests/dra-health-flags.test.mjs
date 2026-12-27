// fleetops dra-health --at, --lookback and --stuck: a value the command can't read is a usage error (exit 2) naming
// the flag, not a report on the default. tests/fixtures/dra-health.json holds DeviceTaintRule drain-node-b-gpu-0 with
// EvictionInProgress=True since 2026-12-09T11:10:00Z and a newest timestamp of 11:40:00Z: 30 min of eviction, so it
// is CRITICAL eviction-stuck under the default --stuck 10m and only a note under --stuck 2h.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { draHealthFlagError } from '../tools/cmd/dra-health.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), FIX = path.join(here, 'fixtures', 'dra-health.json'), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const run = a => spawnSync(process.execPath, [CLI, 'dra-health', FIX, ...a], { encoding: 'utf8' });
const stuck = out => out.split('\n').filter(l => l.startsWith('CRITICAL eviction-stuck: DeviceTaintRule drain-node-b-gpu-0')).length;

test('--stuck 2hours used to report the 30-minute eviction as stuck under the default 10 minutes; now exit 2', () => {
  // what the user meant: two hours of grace, so the 30-minute eviction is a note
  const ok = run(['--stuck', '2h']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(stuck(ok.stdout), 0);
  assert.match(ok.stdout, /eviction-in-progress: DeviceTaintRule drain-node-b-gpu-0/);
  for (const v of ['2hours', '30min', '1 h', '-5m', 'ten']) {
    const r = run(['--stuck', v]);
    assert.equal(r.status, 2, `--stuck ${v}: ${r.stdout}`);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr.trim(), `fleetops dra-health: --stuck takes a duration such as 0, 90s, 10m or 1h (got ${JSON.stringify(v)})`);
  }
  const bare = run(['--stuck']);
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /--stuck takes a duration .*\(no value\)/);
});

test('--lookback and --at it cannot read are exit 2, as text and as --json', () => {
  for (const [a, re] of [[['--lookback', '7days'], /--lookback takes a duration above 0 .*\(got "7days"\)/], [['--lookback', '0'], /--lookback takes a duration above 0 .*\(got "0"\)/],
    [['--lookback'], /--lookback .*\(no value\)/], [['--at', 'yesterday'], /--at takes a time .*\(got "yesterday"\)/], [['--at'], /--at takes a time .*\(no value\)/]]) {
    const r = run(a);
    assert.equal(r.status, 2, `${a.join(' ')}: ${r.stdout}`);
    assert.match(r.stderr, re);
    const j = run([...a, '--json']);
    assert.equal(j.status, 2);
    assert.match(JSON.parse(j.stdout).error, re);
  }
});

test('values it reads are unchanged: the defaults, --stuck 0, --lookback 2d, --at an ISO time or epoch seconds', () => {
  const def = run([]);
  assert.equal(def.status, 0, def.stderr);
  assert.equal(stuck(def.stdout), 1);
  assert.equal(def.stdout, run(['--stuck', '10m', '--lookback', '24h']).stdout);
  assert.equal(stuck(run(['--stuck', '0']).stdout), 1);
  assert.equal(run(['--lookback', '2d']).status, 0);
  const at = run(['--at', '2026-12-09T13:00:00Z']);
  assert.equal(at.status, 0, at.stderr);
  assert.match(at.stdout, /at 2026-12-09T13:00:00Z:/);
  assert.equal(at.stdout, run(['--at', String(Date.parse('2026-12-09T13:00:00Z') / 1000)]).stdout);
  assert.equal(draHealthFlagError({}), null);
  assert.equal(draHealthFlagError({ at: '2026-12-09', lookback: '90s', stuck: '1.5h' }), null);
});
