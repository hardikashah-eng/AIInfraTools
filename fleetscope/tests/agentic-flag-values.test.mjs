// agentic.mjs's numeric flags: a value it cannot use is a usage error (exit 2, naming the flag), never a NaN, a silent
// default or a wrong answer with exit 0. Each case here ran to exit 0 before (see docs/design/2026-12-23-agentic-flag-values.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const A = require('../src/agentic.js');
const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'agentic.mjs');
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });

// 120 sessions of six calls, 10 s apart, each prompt growing by 600 tokens: small enough to run every command in a second
function fixture() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'agentic-flags-')), r = A.rng(3), rows = [];
  for (let s = 0; s < 120; s++) { let t = r() * 3600, isl = 8000; for (let i = 0; i < 6; i++) { rows.push({ t, isl, osl: 100, cached: i ? isl - 600 : 0, session: 'u' + s, api: 3 }); isl += 600; t += 10; } }
  const trace = path.join(d, 'rows.jsonl'); fs.writeFileSync(trace, rows.sort((a, b) => a.t - b.t).map(x => JSON.stringify(x)).join('\n') + '\n');
  const profile = path.join(d, 'profile.json'), f = run(['fit', trace, '-o', profile]); assert.equal(f.status, 0, f.stderr);
  return { d, trace, profile };
}

test('a numeric flag it cannot use is exit 2 naming the flag, with nothing on stdout and no file written', () => {
  const { d, trace, profile } = fixture(), out = path.join(d, 'never.json');
  const cases = [
    [['stats', trace, '--cache-ttl', 'abc'], /--cache-ttl takes seconds/],
    [['fit', trace, '--cache-ttl', '-5', '-o', out], /--cache-ttl takes seconds/],
    [['synth', profile, '--sessions-per-hour', 'abc'], /--sessions-per-hour takes sessions per hour/],
    [['synth', profile, '--sessions-per-hour', '0'], /--sessions-per-hour takes/],
    [['synth', profile, '--sessions-per-hour', '-5'], /--sessions-per-hour takes/],
    [['synth', profile, '--seed', 'abc'], /--seed takes a whole number from 1 to 4294967295 \(got abc\)/],
    [['synth', profile, '--seed', '1.5'], /--seed takes/],
    [['synth', profile, '--seed', '4294967297'], /--seed takes/],
    [['synth', profile, '--hours', '-1'], /--hours takes hours, more than 0 \(got -1\)/],
    [['synth', profile, '--hours', ''], /--hours takes/],
    [['synth', profile, '--hours', '--json'], /--hours needs a value/],
    [['stats', profile, '--sessions-per-hour', '200', '--hours', '0'], /--hours takes/],
    [['size', profile, '--sessions-per-hour', '200', '--tpot', '-3'], /--tpot takes a TPOT target/],
    [['size', profile, '--sessions-per-hour', '200', '--ttft', 'fast'], /--ttft takes a TTFT target/],
    [['size', profile, '--sessions-per-hour', '200', '--kv-offload', '--cpu-kv-gb', 'abc'], /--cpu-kv-gb takes GB/],
    [['size', profile, '--sessions-per-hour', '200', '--kv-offload', '--pcie-gbs', '0'], /--pcie-gbs takes PCIe/],
    [['validate', trace, '--sessions-per-hour', '120', '--seeds', '0'], /--seeds takes a whole number of seeds/],
    [['validate', trace, '--sessions-per-hour', '120', '--seeds', 'abc'], /--seeds takes/],
    [['validate', trace, '--sessions-per-hour', '120', '--holdout', '2'], /--holdout takes the share of sessions held out, between 0 and 1/],
    [['validate', trace, '--sessions-per-hour', '120', '--holdout', '0'], /--holdout takes/],
  ];
  for (const [a, re] of cases) {
    const x = run(a), what = a.slice(2).join(' ');
    assert.equal(x.status, 2, `${what}: exit ${x.status}\n${x.stderr}`);
    assert.match(x.stderr, re, what); assert.match(x.stderr, /^agentic: /, `${what}: a message, not a stack trace`);
    assert.equal(x.stdout, '', `${what}: no output`);
  }
  assert.ok(!fs.existsSync(out), 'fit wrote no profile');
});

test('values it can use read as before; flags left out keep their defaults', () => {
  const { trace, profile } = fixture(), J = x => JSON.parse(x.stdout);
  // the defaults spelt out give the same answer as no flags at all
  const plain = J(run(['stats', trace, '--json'])), spelt = J(run(['stats', trace, '--cache-ttl', '300', '--json']));
  assert.deepEqual(spelt, plain); assert.ok(plain.kvTokens.p95 > 0, 'a KV working set');
  const synth = a => run(['synth', profile, ...a]).stdout;
  assert.equal(synth(['--sessions-per-hour', '60', '--seed', '1', '--hours', '1']), synth(['--sessions-per-hour', '60']));
  assert.notEqual(synth(['--sessions-per-hour', '60', '--seed', '7']), synth(['--sessions-per-hour', '60']), 'a seed is used');
  assert.equal(synth(['--sessions-per-hour', '60', '--seed', '4294967295']).length > 0, true, 'the largest 32-bit seed');
  const half = synth(['--sessions-per-hour', '60', '--hours', '0.5']).trim().split('\n').map(l => JSON.parse(l));
  assert.ok(half.length > 0 && half.every(r => r.t < 1800), 'fractional hours');
  const sz = J(run(['size', profile, '--sessions-per-hour', '200', '--ttft', '2000', '--tpot', '30', '--kv-offload', '--cpu-kv-gb', '200', '--pcie-gbs', '32', '--json']));
  assert.equal(sz.agentic.offload.cpuGBPerGpu, 200); assert.equal(sz.agentic.offload.pcieGBs, 32); assert.ok(sz.agentic.gpus > 0);
  const v = run(['validate', trace, '--sessions-per-hour', '120', '--seeds', '2', '--holdout', '0.4', '--json']); assert.equal(v.status, 0, v.stderr);
  assert.equal(J(v).runs.length, 2);
});
