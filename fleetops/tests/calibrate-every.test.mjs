// fleetops calibrate serving --every: a value setInterval can't keep (0, NaN, under 1 ms, over 2^31 - 1 ms) used to
// re-fit and append calibration records every 1 ms forever. It is now a usage error (exit 2) before the first fit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore } from '../src/store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fleetops-cal-every-'));

// One pool and no serving records: each fit prints one "no serving records" line, so a runaway loop shows at once.
function setup() {
  const dir = tmp(), graph = path.join(dir, 'graph.json'), store = path.join(dir, 'store');
  fs.writeFileSync(graph, JSON.stringify({ nodes: [{ id: 'p', type: 'pool', cfg: { name: 'P' } }], edges: [] }));
  return { dir, graph, store };
}
// A hard timeout and SIGKILL, so a regression ends as a failed test, never as a process left running.
const run = (argv) => spawnSync(process.execPath, [CLI, ...argv], { encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL' });

test('calibrate --every: values setInterval would run every 1 ms are refused, valid ones accepted', async () => {
  const { everySeconds, EVERY_MIN_S, EVERY_MAX_S } = await import('../tools/cmd/calibrate.mjs');
  assert.equal(EVERY_MIN_S, 1);
  assert.equal(EVERY_MAX_S, 2147483);   // floor((2^31 - 1) ms / 1000)
  for (const v of ['0', 'abc', '0.0001', '0.5', '-60', '', 'Infinity', '3000000', '2147484', '1h', true]) {
    const r = everySeconds(v);
    assert.equal(r.seconds, undefined, `${JSON.stringify(v)} is refused`);
    assert.match(r.error, /--every takes the seconds between re-fits, from 1 to 2147483/);
  }
  assert.match(everySeconds(true).error, /got no value/);
  assert.match(everySeconds('abc').error, /got "abc"/);
  for (const [v, s] of [['1', 1], ['3600', 3600], ['90.5', 90.5], ['2147483', 2147483]]) assert.deepEqual(everySeconds(v), { seconds: s });
});

test('calibrate serving --every 0, abc, 3000000 or no value: exit 2 at once, no calibration record written', () => {
  for (const v of [['0'], ['abc'], ['0.0001'], ['3000000'], []]) {
    const { dir, graph, store } = setup();
    try {
      const r = run(['calibrate', 'serving', '--store', store, '--graph', graph, '--every', ...v]);
      assert.notEqual(r.signal, 'SIGKILL', `--every ${v.join('') || '(no value)'} kept running (it used to re-fit every 1 ms)`);
      assert.equal(r.status, 2, `exit code for --every ${v.join('') || '(no value)'}: ${r.stderr}`);
      assert.match(r.stderr, /^error: --every takes the seconds between re-fits/);
      assert.doesNotMatch(r.stdout, /no serving records|re-fitting/);
      assert.equal(new DataStore(store).query('calibration', {}).length, 0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('calibrate serving --every abc --json: the error as JSON, exit 2', () => {
  const { dir, graph, store } = setup();
  try {
    const r = run(['calibrate', 'serving', '--store', store, '--graph', graph, '--every', 'abc', '--json']);
    assert.equal(r.status, 2, r.stderr);
    assert.match(JSON.parse(r.stdout).error, /--every takes the seconds between re-fits/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('calibrate serving without --every still fits once and exits 0', () => {
  const { dir, graph, store } = setup();
  try {
    const r = run(['calibrate', 'serving', '--store', store, '--graph', graph]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /P: no serving records/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
