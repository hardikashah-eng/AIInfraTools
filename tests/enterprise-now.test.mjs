// `aiinfra enterprise maintenance --now` takes plain epoch seconds. Number(' ') is 0 and Number('0x10') is 16
// (ECMA-262 StringToNumber), so a blank or hex --now used to give a 1970 report with exit 0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/aiinfra.mjs', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enterprise-now-'));
const samples = path.join(dir, 'samples.jsonl');
// one GPU, hourly samples over the 24 h before 1700086400 (2023-11-15T22:13:20Z), the epoch in docs/ENTERPRISE-ECONOMICS.md
const NOW = 1700086400;
fs.writeFileSync(samples, Array.from({ length: 24 }, (_, i) => JSON.stringify({ t: NOW - 86400 + i * 3600, node: 'n1', gpu: 0, tempC: 60 })).join('\n') + '\n');
const run = now => spawnSync(process.execPath, [bin, 'enterprise', 'maintenance', '--samples', samples, '--now', now], { encoding: 'utf8' });

for (const bad of [' ', '\t', '0x10', '0b1', '1e9', '+1700086400', '=1700086400', '1700086400 ', '17000864OO']) {
  test(`--now ${JSON.stringify(bad)} is an error, not a report`, () => {
    const r = run(bad);
    assert.equal(r.status, 1, r.stdout);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /--now takes epoch seconds as plain digits/);
  });
}

test('plain epoch seconds still give the report for the hours before --now', () => {
  for (const now of [String(NOW), `${NOW}.5`]) {
    const r = run(now);
    assert.equal(r.status, 0, r.stderr);
    const rep = JSON.parse(r.stdout);
    assert.equal(rep.schema, 'aiinfra.maintenance.v1');
    assert.equal(rep.generatedAt, Number(now));
    assert.equal(rep.to, Math.floor(NOW / 3600) * 3600);
    assert.equal(rep.from, rep.to - 24 * 3600);
  }
});

test('a missing --now keeps its own message', () => {
  const r = spawnSync(process.execPath, [bin, 'enterprise', 'maintenance', '--samples', samples], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /explicit --now required/);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
