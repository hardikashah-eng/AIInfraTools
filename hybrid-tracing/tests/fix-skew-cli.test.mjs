// fix-skew's command line: `--flag=value`, several trace files, and unknown flags. The skew maths is in skew.test.mjs.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate } from '../src/synth.mjs';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'fix-skew.mjs');
const run = (...args) => {
  const r = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const json = (r, code = 0) => { assert.equal(r.code, code, r.err); return JSON.parse(r.out); };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-skew-cli-'));
// 50 synthetic requests: an on-prem gateway and prefill hosts, neocloud decode hosts with known clock offsets
const traces = path.join(dir, 'a.json'), copy = path.join(dir, 'b.json');
fs.writeFileSync(traces, JSON.stringify(generate({ requests: 50 }).request));
fs.copyFileSync(traces, copy);
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('--ref-site=neocloud anchors on the neocloud site, as --ref-site neocloud does', () => {
  const spaced = json(run(traces, '--dry-run', '--json', '--ref-site', 'neocloud'));
  const eq = json(run(traces, '--dry-run', '--json', '--ref-site=neocloud'));
  const onprem = json(run(traces, '--dry-run', '--json'));
  assert.notDeepEqual(spaced.offsets, onprem.offsets, 'the reference site changes the offsets');
  assert.deepEqual(eq.offsets, spaced.offsets);
  assert.equal(eq.rows.find(r => r.method === 'reference').site, 'neocloud');
});

test('a boolean flag before the files does not swallow the first file', () => {
  const one = json(run(traces, '--dry-run', '--json'));
  const both = json(run('--json', '--dry-run', traces, copy));
  assert.equal(both.spans, 2 * one.spans, 'both files are read');
  const first = run('--dry-run', traces);
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, new RegExp(`^${one.spans} spans`));
});

test('an unknown or misspelt flag is a usage error, not a silent default', () => {
  const r = run(traces, '--dry-run', '--refsite', 'neocloud');
  assert.equal(r.code, 2);
  assert.match(r.err, /refsite/);
  assert.equal(r.out, '');
});

test('--min-correction-ns=N is read, and a bad value is refused', () => {
  const all = json(run(traces, '--json', '-o', path.join(dir, 'out1.json')));
  // no offset is 1 s or more, so nothing is corrected and the ordering violations remain (exit 1)
  const big = json(run(traces, '--json', '--min-correction-ns=1000000000', '-o', path.join(dir, 'out2.json')), 1);
  assert.ok(all.corrected > 0);
  assert.equal(all.after.startBeforeParent + all.after.endAfterParent, 0);
  assert.equal(big.corrected, 0);
  assert.ok(big.after.startBeforeParent > 0);
  const bad = run(traces, '--min-correction-ns=lots');
  assert.equal(bad.code, 2);
  assert.match(bad.err, /min-correction-ns/);
});

test('--help prints the usage and exits 0; --demo still takes an optional request count', () => {
  const h = run('--help');
  assert.equal(h.code, 0);
  assert.match(h.out, /fix-skew\.mjs <traces/);
  assert.ok(json(run('--demo', '--json')).spans > json(run('--demo', '20', '--json')).spans);
  assert.equal(run('--demo', traces).code, 2);
});
