// A number flag given an empty or blank value (`--ttl ''`, `--days=`, `--days ' '`) is a usage error, not 0.
// Number('') and Number(' ') are 0 (ECMA-262 StringToNumber), so num() used to read them as a value of 0, exit 0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { num, UsageError } from '../src/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), ...args], { encoding: 'utf8', cwd: ROOT });

test('num: an empty or blank value is a usage error, not 0', () => {
  for (const v of ['', ' ', '\t', '  \n']) assert.throws(() => num({ k: v }, 'k', 5), UsageError, JSON.stringify(v));
  assert.throws(() => num({ k: '' }, 'k', 5), /--k takes a number \(got ""\)/);
});

test('num: usable values and the default read as before', () => {
  assert.equal(num({ k: '0' }, 'k', 5), 0);
  assert.equal(num({ k: ' 3 ' }, 'k', 5), 3);
  assert.equal(num({ k: '2.5' }, 'k', 5), 2.5);
  assert.equal(num({ k: 7 }, 'k', 5), 7);
  assert.equal(num({}, 'k', 5), 5);
  assert.throws(() => num({ k: true }, 'k', 5), UsageError);
  assert.throws(() => num({ k: 'abc' }, 'k', 5), UsageError);
});

const KV = ['kv-tiers', '--trace', 'examples/kv-tiers-trace.jsonl', '--model', 'qwen3-32b', '--gpu', 'H100', '--replicas', '2', '--cpu-gb', '64'];

test('kv-tiers --ttl with an empty value is exit 2, not a 0 s TTL that serves nothing from cache', () => {
  const base = run([...KV, '--json']);
  assert.equal(base.status, 0, base.stderr);
  for (const args of [['--ttl', ''], ['--ttl', ' '], ['--ttl=']]) {
    const r = run([...KV, ...args]);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}`);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /--ttl takes a number/);
  }
  const zero = run([...KV, '--ttl', '0', '--json']);
  assert.equal(zero.status, 0, zero.stderr);
});

const RETIRE = ['retire', '--config', 'examples/retire-litellm.yaml', '--catalog', 'examples/retire-costmap.json',
  '--retire', 'examples/retire-notices.csv', '--usage', 'examples/retire-usage.csv', '--date', '2026-12-10'];

test('retire --days with an empty value is exit 2, not a 0-day window that hides the groups about to stop answering', () => {
  for (const args of [['--days', ''], ['--days', ' '], ['--days=']]) {
    const r = run([...RETIRE, ...args]);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}`);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /--days takes a number/);
  }
  const ok = run([...RETIRE, '--days', '45', '--json']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).counts.dead, 1);
});
