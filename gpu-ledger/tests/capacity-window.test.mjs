// A capacity entry with its own from/to (the cluster grew mid-month, or a pool was added part-way through) counted
// every allocation of the ledger's window against it, not only the GPU-seconds inside its own period. A cluster that
// went from 8 to 16 H100s on the 16th, with 8 GPUs busy only before the 16th, reported the second half as 50%
// allocated when nobody used it, and a job that ran all month against capacity listed only for the second half was
// flagged as twice the capacity given.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ledger } from '../src/ledger.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), run = promisify(execFile);
const cli = path.join(here, '..', 'tools', 'ledger.mjs');
const D = 86400, T0 = Date.parse('2026-01-01T00:00:00Z') / 1000, MID = T0 + 15 * D, END = T0 + 30 * D;
const firstHalf = { id: 'a', start: T0, end: MID, gpus: 8, gpuType: 'H100', cluster: 'c', team: 'nlp', status: 'succeeded' };
const grew = [{ cluster: 'c', gpuType: 'H100', gpus: 8, from: T0, to: MID }, { cluster: 'c', gpuType: 'H100', gpus: 16, from: MID, to: END }];
const prices = { gpus: { H100: { onprem: 2 } } };

test('a capacity entry counts only the allocations inside its own from–to', () => {
  const L = ledger([firstHalf], { from: T0, to: END, capacity: grew, prices });
  const [before, after] = L.unallocated;
  assert.equal(before.allocated, 8 * 15 * D);
  assert.equal(before.unallocated, 0);
  assert.equal(after.capacity, 16 * 15 * D);
  assert.equal(after.allocated, 0, 'nothing ran after the 16th');
  assert.equal(after.unallocated, 16 * 15 * D);
  assert.equal(after.share, 1);
  assert.equal(after.cost, 16 * 15 * 24 * 2);
});

test('work outside a capacity entry\'s period is not flagged as over its capacity', () => {
  const allMonth = { ...firstHalf, id: 'b', end: END, gpus: 16 };
  const [u] = ledger([allMonth], { from: T0, to: END, capacity: [grew[1]], prices }).unallocated;
  assert.equal(u.overcommitted, null);
  assert.equal(u.allocated, 16 * 15 * D);
  assert.equal(u.unallocated, 0);
});

test('a row that straddles the entry\'s start counts only its part inside', () => {
  const straddle = { ...firstHalf, id: 'c', start: MID - 5 * D, end: MID + 5 * D, gpus: 4 };
  const [, after] = ledger([straddle], { from: T0, to: END, capacity: grew, prices }).unallocated;
  assert.equal(after.allocated, 4 * 5 * D);
  assert.equal(after.unallocated, 16 * 15 * D - 4 * 5 * D);
});

test('capacity without from/to still takes every allocation in the window', () => {
  const [u] = ledger([firstHalf], { from: T0, to: END, capacity: [{ cluster: 'c', gpuType: 'H100', gpus: 16 }], prices }).unallocated;
  assert.equal(u.allocated, 8 * 15 * D);
  assert.equal(u.unallocated, 16 * 30 * D - 8 * 15 * D);
});

test('gpu-ledger report: the half after the cluster grew is all unallocated', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gl-capwin-'));
  try {
    fs.writeFileSync(path.join(dir, 'usage.jsonl'), JSON.stringify(firstHalf) + '\n');
    fs.writeFileSync(path.join(dir, 'cap.json'), JSON.stringify(grew.map(c => ({ ...c, from: new Date(c.from * 1000).toISOString(), to: new Date(c.to * 1000).toISOString() }))));
    fs.writeFileSync(path.join(dir, 'prices.json'), JSON.stringify(prices));
    const { stdout } = await run(process.execPath, [cli, 'report', '--usage', path.join(dir, 'usage.jsonl'), '--capacity', path.join(dir, 'cap.json'),
      '--prices', path.join(dir, 'prices.json'), '--from', '2026-01-01T00:00:00Z', '--to', '2026-01-31T00:00:00Z']);
    assert.match(stdout, /unallocated c H100: 100% of capacity \(5,760 GPU-h/);
    assert.doesNotMatch(stdout, /unallocated c H100: 50%/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
