// Injection ids name one injection. Two live injections of the same fault started in the same second (a game day
// with --cooldown 0 and faults that have no undo, such as xid, or two `fleetops inject` runs started together) must
// still get different ids: the id is what `data query injection --where id=…` finds, what `rca bench` prints for
// each scored injection, and what the window diagnosed for an undetected one is named after.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore } from '../src/store.mjs';
import * as B from '../src/bench.mjs';
import * as I from '../src/inject.mjs';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'fleetops.mjs');
const T1 = Date.UTC(2026, 0, 15, 12, 0, 0) / 1000;

// Two XIDs on two nodes at the same instant: xid has no undo, so run() returns right after the apply, and a game
// day with cooldown 0 starts the next step within the same second. The fake runner and fixed clock make that exact.
async function twoXids(store) {
  const opts = { live: true, forS: 600, store, log: () => {}, now: () => T1 + 0.25, runner: () => ({ status: 0 }), sleep: async () => {} };
  const a = await I.run(I.prepare('xid', { node: 'node-03', gpu: '1', xid: '79' }, { allow: ['node-03'] }), opts);
  const b = await I.run(I.prepare('xid', { node: 'node-07', gpu: '0', xid: '79' }, { allow: ['node-07'] }), opts);
  return [a, b];
}

test('inject ids: two injections of one fault in the same second get different ids, each still naming fault and start', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetops-inject-ids-')), store = new DataStore(dir);
  const [a, b] = await twoXids(store);
  assert.notEqual(a.id, b.id, `both injections were labeled ${a.id}`);
  for (const r of [a, b]) assert.match(r.id, new RegExp(`^inj-xid-${Math.floor(T1)}-[0-9a-f]{8}$`));

  // the id finds its own injection and only that one, through the CLI
  const q = id => execFileSync(process.execPath, [cli, 'data', 'query', 'injection', '--where', `id=${id}`, '--store', dir, '--json'], { encoding: 'utf8' });
  const ra = JSON.parse(q(a.id)).records, rb = JSON.parse(q(b.id)).records;
  assert.deepEqual(ra.map(r => r.nodes), [['node-03']]);
  assert.deepEqual(rb.map(r => r.nodes), [['node-07']]);
});

test('inject ids: rca bench scores each same-second injection under its own id and its own window', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetops-inject-ids-')), store = new DataStore(dir);
  const [a, b] = await twoXids(store);
  const r = B.evalInjections(store);
  assert.equal(r.injections, 2);
  assert.deepEqual(r.rows.map(x => x.id).sort(), [a.id, b.id].sort());
  assert.equal(new Set(r.rows.map(x => x.id)).size, 2, `rows: ${r.rows.map(x => x.id).join(', ')}`);
});
