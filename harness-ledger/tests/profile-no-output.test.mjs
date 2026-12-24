// A workload class with no output tokens recorded (a Mooncake trace without output_length, a gateway log without
// usage) has no fresh-input-per-output ratio. `profile` and `assess` crashed on it ("Cannot read properties of null
// (reading 'toFixed')", exit 1) because the null ratio passed `null <= 1` as decode-bound.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { call } from '../src/record.mjs';
import { profile, profileText } from '../src/profile.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'harness-ledger.mjs');
const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', timeout: 120000 });

test('profile: a class with no output tokens is bound "unknown", not decode, and does not crash', () => {
  const calls = [0, 1].map(i => call({ t: i * 10, harness: 'h', session: `s${i}`, id: `c${i}`, model: 'm', input: 1200, cacheRead: 0, cacheWrite: 0, output: 0 }));
  const P = profile(calls);
  assert.equal(P.classes.length, 1);
  const c = P.classes[0];
  assert.equal(c.freshPerOutput, null);
  assert.equal(c.bound, 'unknown');
  assert.match(c.why, /no output tokens recorded in 2 calls/);
  // no prefill/decode advice is made up from a ratio that isn't there
  assert.ok(!c.advice.some(a => ['more-prefill', 'spec-decode', 'fp8-kv'].includes(a.id)), c.advice.map(a => a.id).join(','));
  assert.match(profileText(P), /unknown/);
});

test('profile: a class with output keeps its bound next to one without', () => {
  const calls = [
    call({ t: 0, harness: 'h', session: 'a', id: 'a1', model: 'm', input: 1200, cacheRead: 0, cacheWrite: 0, output: 0 }),
    ...[0, 1, 2].map(i => call({ t: 100 + i, harness: 'h', session: 'b', id: `b${i}`, model: 'm', input: 100, cacheRead: 0, cacheWrite: 0, output: 400, toolCalls: [{ name: 'x', id: `x${i}` }] })),
  ];
  const by = Object.fromEntries(profile(calls).classes.map(c => [c.class, c.bound]));
  assert.deepEqual(by, { realtime: 'unknown', agentic: 'decode' });
});

test('harness-ledger profile and assess on a Mooncake trace without output_length', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-noout-'));
  const f = path.join(dir, 'trace.jsonl');
  fs.writeFileSync(f, ['{"timestamp":0,"input_length":1200,"hash_ids":[1,2,3]}', '{"timestamp":1000,"input_length":1200,"hash_ids":[1,2,3]}'].join('\n') + '\n');
  try {
    const p = run('profile', f);
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, /unknown/);
    const a = run('assess', f, '--json');
    assert.equal(a.status, 0, a.stderr);
    assert.deepEqual(JSON.parse(a.stdout).summary.classes.map(c => c.bound), ['unknown']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
