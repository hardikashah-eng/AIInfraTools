// A rollup run rolls up the day it runs in, so that day's rollup holds only the hours before the run. The next run
// must roll it up again, or the rest of the day never reaches the rollup and `compact` drops the raw day for good.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore } from '../src/store.mjs';
import * as R from '../src/retention.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'fleetops.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fleetops-rollup-day-'));
const D0 = Date.UTC(2026, 11, 20) / 1000, H = 3600;
// one sample per GPU a minute past each hour, for hours [a, b) counted from D0
const hours = (a, b) => { const out = []; for (let h = a; h < b; h++) for (const gpu of ['0', '1']) out.push({ t: D0 + h * H + 60, node: 'n1', gpu, vendor: 'nvidia', kind: 'gpu', sm: 0.5, powerW: 300 }); return out; };
const hourly = s => new DataStore(path.join(s.dir, 'rollup-3600')).query('device');

test('rollup: the day a run rolled up part of is rolled up again on the next run, not left at the hours before the run', async () => {
  const s = new DataStore(tmp());
  s.append('device', hours(0, 3));                         // the nightly CronJob runs at 03:17 UTC on 2026-12-20
  await R.rollup(s, { steps: [3600] });
  assert.equal(hourly(s).length, 3 * 2);
  s.append('device', hours(3, 24 + 3));                    // the rest of 2026-12-20 and the next night's first hours
  const r = await R.rollup(s, { steps: [3600] });
  assert.deepEqual(r.map(x => [x.day, x.raw, x.rolled]), [['2026-12-20', 24 * 2, 24 * 2], ['2026-12-21', 3 * 2, 3 * 2]]);
  const day1 = hourly(s).filter(x => x.t < D0 + 86400);
  assert.equal(day1.length, 24 * 2, 'every hour of 2026-12-20, two GPUs');
  assert.equal(new Set(day1.map(x => `${x.gpu}|${x.t}`)).size, day1.length, 'no hour twice');

  // a week on, compact drops the raw day: the hourly rollup still has the whole day
  const c = await R.compact(s, { rawDays: 7, now: D0 + 10 * 86400, apply: true, steps: [3600] });
  assert.ok(c.plan.some(p => p.day === '2026-12-20' && p.dropped));
  assert.equal(s.days('device').length, 0);
  assert.equal(hourly(s).filter(x => x.t < D0 + 86400).length, 24 * 2);
});

test('rollup: only the newest rolled-up day is rolled up again; older days and days whose raw data is gone are left as they are', async () => {
  const s = new DataStore(tmp());
  s.append('device', hours(0, 72));                        // three whole days
  assert.equal((await R.rollup(s, { steps: [3600] })).length, 3);
  const again = await R.rollup(s, { steps: [3600] });
  assert.deepEqual(again.map(x => x.day), ['2026-12-22'], 'the two older days were over when they were rolled up');
  s.dropDay('device', '2026-12-22');
  assert.deepEqual(await R.rollup(s, { steps: [3600] }), [], 'nothing to roll: the newest rolled day has no raw data left');
  assert.equal(hourly(s).length, 72 * 2, 'its rollup stays');
});

test('fleetops data rollup (CLI): a second night completes the day the first night rolled up part of', () => {
  const s = new DataStore(tmp());
  s.append('device', hours(0, 3));
  execFileSync(process.execPath, [CLI, 'data', 'rollup', '--steps', '3600', '--store', s.dir], { encoding: 'utf8' });
  s.append('device', hours(3, 24));
  const out = execFileSync(process.execPath, [CLI, 'data', 'rollup', '--steps', '3600', '--store', s.dir], { encoding: 'utf8' });
  assert.match(out, /2026-12-20 {2}3600 s: 48 samples → 48 records/);
  assert.equal(hourly(s).length, 24 * 2);
});
