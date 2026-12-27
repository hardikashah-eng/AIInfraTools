// fleetops impact: an --at time or a --lookback duration that cannot be used is a usage error (exit 2, nothing on
// stdout), not a wrong verdict with exit 0. Before: --lookback 2days, 48hours or -2d (not a duration dur() reads) and a
// bare --lookback fell back to the default 24 h without a word, so a hard Xid 40 h back was left out and the GPU read
// NO-EVIDENCE where --lookback 2d says DRAIN; --lookback 0 made the evidence window empty; --at junk or a bare --at
// answered for the newest record in the store instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openStore } from '../src/store.mjs';
import { impactFlagError } from '../tools/cmd/impact.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const T = Date.parse('2026-12-08T18:00:00Z') / 1000, H = 3600;
const run = a => spawnSync(process.execPath, [CLI, 'impact', ...a], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });

// node-b runs chat-0; its GPU 6 fell off the bus 40 h before the newest record (outside the default 24 h lookback)
async function store() {
  const s = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fo-impact-flags-')), 's'), st = await openStore(s);
  st.append('inventory', [{ t: T - 50 * H, node: 'node-b', vendor: 'nvidia', kind: 'gpu', sku: 'H100', devices: 8, gpus: Array.from({ length: 8 }, (_, i) => ({ gpu: String(i) })), source: 'nvidia-smi' }]);
  st.append('placement', [{ t: T - 5 * H, job: 'chat', pod: 'chat-0', class: 'inference', node: 'node-b', gpuCount: 8, start: T - 5 * H, source: 'kubernetes' }]);
  st.append('log', [
    { t: T - 40 * H, node: 'node-b', gpu: '6', code: 'xid79', class: 'bus', severity: 'hard', msg: 'GPU has fallen off the bus', source: 'kernel' },
    { t: T, node: 'node-b', code: 'info', class: 'info', severity: 'info', msg: 'tick', source: 'kernel' },
  ]);
  return s;
}

test('unusable --at and --lookback values are exit 2 with the flag named, and nothing on stdout', async () => {
  const s = await store();
  for (const [flags, re] of [
    [['--lookback', '2days'], /^fleetops impact: --lookback takes a duration above 0 such as 90s, 30m, 6h or 2d \(got "2days"\)$/m],
    [['--lookback', '48hours'], /--lookback takes a duration .*\(got "48hours"\)/],
    [['--lookback', '-2d'], /--lookback takes a duration .*\(got "-2d"\)/],
    [['--lookback', '0'], /--lookback takes a duration above 0 .*\(got "0"\)/],
    [['--lookback'], /--lookback takes a duration .*\(no value\)/],
    [['--at', 'junk'], /^fleetops impact: --at takes a time such as 2026-12-09T03:00:00Z, a date or epoch seconds \(got "junk"\)$/m],
    [['--at'], /--at takes a time .*\(no value\)/],
  ]) {
    const r = run(['node-b/6', '--store', s, ...flags]);
    assert.equal(r.status, 2, `${flags.join(' ')}: ${r.stdout}`);
    assert.match(r.stderr, re, flags.join(' '));
    assert.equal(r.stdout, '', `${flags.join(' ')}: nothing on stdout`);
  }
  const j = run(['node-b/6', '--store', s, '--lookback', '2days', '--json']);
  assert.equal(j.status, 2);
  assert.match(JSON.parse(j.stdout).error, /^fleetops impact: --lookback takes a duration/);
});

test('good values still answer: --lookback 2d sees the 40 h old Xid and says drain; the default 24 h does not', async () => {
  const s = await store();
  const two = run(['node-b/6', '--store', s, '--lookback', '2d']);
  assert.equal(two.status, 0, two.stderr);
  assert.match(two.stdout, /^node-b\/6 at 2026-12-08T18:00:00Z: gpu; 1 GPU\(s\) on node-b$/m);
  assert.match(two.stdout, /hard {2}node-b\/6 {2}log xid79/);
  assert.match(two.stdout, /^DRAIN: /m);
  const dflt = run(['node-b/6', '--store', s]);
  assert.equal(dflt.status, 0, dflt.stderr);
  assert.match(dflt.stdout, /^NO-EVIDENCE: /m);
  const at = JSON.parse(run(['node-b/6', '--store', s, '--at', '2026-12-08T18:00:00Z', '--lookback', '48h', '--json']).stdout).impact;
  assert.equal(at.at, T);
  assert.equal(at.action.verdict, 'drain');
  assert.deepEqual(at.evidence.map(e => e.code), ['xid79']);
});

test('impactFlagError: undefined flags pass; times and durations dur() and time() read pass', () => {
  assert.equal(impactFlagError({}), null);
  for (const o of [{ at: '2026-12-08' }, { at: '1765216800' }, { at: '2026-12-08T18:00:00Z' }, { lookback: '90s' }, { lookback: '30m' }, { lookback: '1.5h' }, { lookback: '7d' }, { lookback: '3600' }]) assert.equal(impactFlagError(o), null, JSON.stringify(o));
  assert.match(impactFlagError({ lookback: '1w' }), /--lookback takes a duration/);
});
