// aiinfra inference lora: an adapter row it can't use is exit 2 naming the row, not a plan for fewer adapters.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeAdapters } from '../src/lora.mjs';
import { UsageError } from '../src/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lora-rows-'));
const file = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const lora = f => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'lora', '--adapters', f, '--replicas', '2', '--json'], { encoding: 'utf8', cwd: ROOT });

test('a row with an unreadable or negative rate or rank, or no name, is exit 2 naming the row and field', () => {
  for (const [row, msg] of [
    ['b,sixteen,1', /row 2 \(b\): rank takes a whole number above 0 \(got sixteen\)/],
    ['b,0,1', /row 2 \(b\): rank takes/],
    ['b,12.5,1', /row 2 \(b\): rank takes/],
    ['b,1024,1', /row 2 \(b\): rank 1024 is above 512, the largest --max-lora-rank vLLM accepts/],
    ['b,16,-1', /row 2 \(b\): rps takes a number 0 or above \(got -1\)/],
    ['b,16,1x', /row 2 \(b\): rps takes a number 0 or above \(got 1x\)/],
    [',16,3', /row 2: needs a name/],
  ]) {
    const r = lora(file('a.csv', `name,rank,rps\na,16,2\n${row}\n`));
    assert.equal(r.status, 2, `${row}: ${r.stdout}`);
    assert.match(r.stderr, msg, row);
    assert.equal(r.stdout, '', `${row}: no plan`);
  }
});

test('every usable row is planned; blank rows and blank cells keep their old meaning', () => {
  const r = lora(file('ok.csv', 'name,rank,rps\na,16,2\n\nb,,1\nc,32,\n'));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).spread.replicas[0].names, ['a', 'b', 'c']);
  assert.deepEqual(normalizeAdapters([{ name: 'a', rank: 8, requests_per_day: 86400, requests_per_hour: 1 }, {}]).map(a => [a.name, a.rank, a.rps]), [['a', 8, 1]],
    'requests_per_day before requests_per_hour, as before; an empty row is skipped');
});

test('a rate in any unit is checked; JSON that is not a list of rows is exit 2, not a crash', () => {
  assert.throws(() => normalizeAdapters([{ name: 'a', requests_per_day: 'lots' }], 'x.json'), e => e instanceof UsageError && /x\.json row 1 \(a\): requests_per_day takes/.test(e.message));
  assert.throws(() => normalizeAdapters([{ name: 'a', requests_per_hour: -5 }]), /requests_per_hour takes a number 0 or above/);
  assert.throws(() => normalizeAdapters([{ name: 'a', rps: 1 }, { name: 'a', rps: 2 }]), e => e instanceof UsageError && /listed twice/.test(e.message));
  const obj = lora(file('one.json', '{"name":"a","rps":1}'));
  assert.equal(obj.status, 2); assert.match(obj.stderr, /expected rows/);
  const nul = lora(file('nul.json', '[{"name":"a","rps":1},null]'));
  assert.equal(nul.status, 2); assert.match(nul.stderr, /row 2: expected a row/);
});
