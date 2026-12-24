// fleetops availability: availability is reported to the precision an SLO is written in. Rounded to four decimals, a
// model with 4 failures in 100,000 requests read 100.000%, a breached model read exactly its 99.99% SLO, and a day
// below a 99.99% SLO rounded up to it and dropped out of the worst days.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore } from '../src/store.mjs';
import { availability } from '../src/availability.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), cli = path.join(here, '..', 'tools', 'fleetops.mjs');
const D = 86400, day0 = 1754006400; // 2025-08-01T00:00:00Z
// one record per day, each a full day's counts
const days = (model, failed) => failed.map((f, i) => ({ t: day0 + (i + 1) * D, gateway: 'gw', model, windowS: D, requests: 100000, failed: f }));

test('availability: a model with failures is never 100%, and a value is kept to six decimals', () => {
  const r = availability(days('a', [4]), { slo: 99.5 });
  const a = r.models[0];
  assert.equal(a.failed, 4);
  assert.equal(a.availability, 0.99996, '4 of 100,000 failed');
  assert.notEqual(a.periods[0].availability, 1);
  assert.equal(r.fleet.availability, 0.99996);
  assert.equal(r.fleet.withAll.availability, 0.99996);
});

test('availability: a day below a 99.99% SLO is one of the worst days, even when it is within 0.005% of it', () => {
  // day 1: 14 of 100,000 failed (99.986%, below 99.99%); day 2: none. The model as a whole meets the SLO (99.993%).
  const m = availability(days('b', [14, 0]), { slo: 99.99 }).models[0];
  assert.equal(m.met, true);
  assert.equal(m.periods[0].availability, 0.99986);
  assert.deepEqual(m.worst.map(w => w.t), [day0], 'the day that breached is named');
  // a breached model's availability is below its SLO in the JSON too, not rounded up to it
  const b = availability(days('c', [14]), { slo: 99.99 }).models[0];
  assert.equal(b.met, false);
  assert.ok(b.availability < b.slo, `${b.availability} < ${b.slo}`);
});

test('CLI: the text report never prints a breached model at its SLO, nor a model with failures at 100%', () => {
  const store = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'avail-round-')), 'store');
  new DataStore(store).append('gateway', [...days('breached', [14]), ...days('few', [4]), ...days('near', [504])]);
  const run = slo => spawnSync(process.execPath, [cli, 'availability', '--slo', slo, '--store', store], { encoding: 'utf8' });
  const four = run('99.99');
  assert.equal(four.status, 0, four.stderr);
  assert.match(four.stdout, /against a 99\.990% SLO/);
  assert.match(four.stdout, /BREACHED +99\.986% +100000 requests +14 failed/);
  assert.match(four.stdout, /\n +2025-08-01 +99\.986% +14 of 100000 failed/, 'the breaching day is listed');
  const easy = run('99.5');
  assert.equal(easy.status, 0, easy.stderr);
  assert.match(easy.stdout, /met +99\.996% +100000 requests +4 failed .*gw\/few/);
  assert.match(easy.stdout, /BREACHED +99\.49% +100000 requests +504 failed .*gw\/near/, '99.496% is below 99.5%, not printed as 99.50%');
  assert.doesNotMatch(easy.stdout, /100\.000%/);
});
