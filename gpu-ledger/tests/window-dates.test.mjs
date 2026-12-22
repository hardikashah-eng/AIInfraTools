// A commitment's and a capacity entry's from/to come from a JSON config, which writes them as ISO dates
// (examples/ledger.example.json does). They were compared with the window's epoch seconds as they were, so the window
// became NaN and the entry was dropped: an under-used commitment was never reported, unallocated capacity never counted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ledger, epochS } from '../src/ledger.mjs';
import { insights } from '../src/insights.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), run = promisify(execFile);
const cli = path.join(here, '..', 'tools', 'ledger.mjs'), example = path.join(here, '..', 'examples', 'ledger.example.json');
const H = 3600, D = 86400, T0 = Date.parse('2026-03-02T00:00:00Z') / 1000, W = 7 * D;
// 8 neocloud H100s for a week, inside the example's 64-GPU neocloud commitment (2026-01-01 to 2027-01-01)
const job = { id: 'a', start: T0, end: T0 + W, gpus: 8, gpuType: 'H100', provider: 'neocloud', team: 'nlp', user: 'ann', name: 'train-x', status: 'succeeded' };
const commitmentOf = L => insights(L).filter(x => x.kind === 'commitment');

test('a commitment with ISO from/to is measured, as with epoch seconds', () => {
  const iso = { gpus: { H100: { neocloud: 2.49 } }, commitments: [{ provider: 'neocloud', gpuType: 'H100', gpus: 64, rate: 2.1, from: '2026-01-01T00:00:00Z', to: '2027-01-01T00:00:00Z' }] };
  const epoch = { ...iso, commitments: [{ ...iso.commitments[0], from: Date.parse('2026-01-01T00:00:00Z') / 1000, to: Date.parse('2027-01-01T00:00:00Z') / 1000 }] };
  const [a] = commitmentOf(ledger([job], { prices: iso, from: T0, to: T0 + W }));
  const [b] = commitmentOf(ledger([job], { prices: epoch, from: T0, to: T0 + W }));
  assert.ok(a, 'the under-used commitment is reported');
  assert.match(a.title, /neocloud H100 commitment 13% used/);
  assert.deepEqual(a, b);
});

test('the period of an ISO-dated commitment still limits it', () => {
  // the commitment starts half-way through the week: 8 of 8 GPUs used in the 3.5 days it covers
  const prices = { gpus: { H100: { neocloud: 2 } }, commitments: [{ provider: 'neocloud', gpuType: 'H100', gpus: 8, rate: 2, from: new Date((T0 + W / 2) * 1000).toISOString() }] };
  const L = ledger([job], { prices, from: T0, to: T0 + W });
  assert.equal(commitmentOf(L).length, 0, 'fully used inside its period');
  assert.equal(L.prices.commitments[0].from, T0 + W / 2);
});

test('capacity with ISO from/to counts the unallocated GPUs in that period', () => {
  const capacity = [{ cluster: 'c', gpuType: 'H100', gpus: 16, from: new Date(T0 * 1000).toISOString(), to: new Date((T0 + W) * 1000).toISOString() }];
  const L = ledger([{ ...job, cluster: 'c' }], { from: T0, to: T0 + W, capacity });
  assert.equal(L.unallocated.length, 1);
  assert.equal(L.unallocated[0].capacity, 16 * W);
  assert.equal(L.unallocated[0].unallocated, 8 * W);
  assert.equal(L.unallocated[0].share, 0.5);
});

test('epoch seconds and numeric strings are read as they are; an absent bound stays absent', () => {
  assert.equal(epochS(1767225600, 'x'), 1767225600);
  assert.equal(epochS('1767225600', 'x'), 1767225600);
  assert.equal(epochS('2026-01-01T00:00:00Z', 'x'), 1767225600);
  assert.equal(epochS(undefined, 'x'), undefined);
  assert.equal(epochS(null, 'x'), null);
});

test('a date that does not parse is an error naming the entry, not a silent drop', () => {
  const prices = { gpus: { H100: { neocloud: 2 } }, commitments: [{ provider: 'neocloud', gpuType: 'H100', gpus: 8, rate: 2, from: 'next spring' }] };
  assert.throws(() => ledger([job], { prices, from: T0, to: T0 + W }), /prices\.commitments\[0\] from: "next spring" is not a date/);
  assert.throws(() => ledger([job], { from: T0, to: T0 + W, capacity: [{ gpuType: 'H100', gpus: 8, to: 'soon' }] }), /capacity\[0\] to: "soon" is not a date/);
});

test('the CLI with the shipped example config reports the under-used commitment', async () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-dates-')), 'u.jsonl');
  fs.writeFileSync(f, JSON.stringify(job) + '\n');
  const { stdout } = await run(process.execPath, [cli, 'insights', '--usage', f, '--config', example, '--json']);
  const c = JSON.parse(stdout).insights.filter(x => x.kind === 'commitment');
  assert.equal(c.length, 1);
  assert.match(c[0].title, /neocloud H100 commitment 13% used/);
  assert.equal(c[0].savings.gpuHMonth, (64 - 8) * W / H * (30 * D / W));
});
