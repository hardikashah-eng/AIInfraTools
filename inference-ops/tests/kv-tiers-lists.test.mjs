// kv-tiers --ttls and --sizes: an empty, unreadable or negative entry is a usage error (exit 2), not a 0 s TTL row
// or a NaN / negative GB sweep row with exit 0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'kv-tiers',
  '--trace', 'examples/kv-tiers-trace.jsonl', '--model', 'qwen3-32b', '--gpu', 'H100', ...args], { encoding: 'utf8', cwd: ROOT });

test('kv-tiers --ttls: an empty, blank, unreadable or negative entry, or no list at all, is exit 2', () => {
  for (const args of [['--ttls', '60,,300'], ['--ttls', ' '], ['--ttls=60,'], ['--ttls', 'abc'], ['--ttls', '60,abc'], ['--ttls=-1,60'], ['--ttls'], ['--ttls=']]) {
    const r = cli([...args, '--json']);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout.slice(0, 200)}`);
    assert.match(r.stderr, /--ttls takes seconds, 0 or more \(or none\), comma-separated/);
    assert.equal(r.stdout, '');
  }
});

test('kv-tiers --sizes: an empty, unreadable or negative size, or no list at all, is exit 2', () => {
  for (const args of [['--sizes', '0,,128'], ['--sizes', '0,abc,128'], ['--sizes=-64,128'], ['--sizes', '0,128,'], ['--sizes'], ['--sizes='], ['--sizes', 'inf']]) {
    const r = cli([...args, '--json']);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout.slice(0, 200)}`);
    assert.match(r.stderr, /--sizes takes sizes in GB, 0 or more, comma-separated/);
    assert.equal(r.stdout, '');
  }
});

test('kv-tiers --ttls and --sizes still take spaced entries, none, inf and infinity', () => {
  const r = cli(['--ttls', ' 1, 60 ,None,inf,Infinity,0', '--sizes', '0, 64,128', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.byTtl.map(x => x.ttl), [1, 60, null, null, null, 0]);
  assert.deepEqual(j.sweep.rows.map(x => x.size), [0, 64e9, 128e9]);
  // the same TTL and size given alone match the lists' rows
  const one = JSON.parse(cli(['--ttls', '60', '--sizes', '64', '--json']).stdout);
  assert.equal(one.byTtl[0].hit, j.byTtl[1].hit);
  assert.equal(one.sweep.rows[0].hit, j.sweep.rows[1].hit);
});
