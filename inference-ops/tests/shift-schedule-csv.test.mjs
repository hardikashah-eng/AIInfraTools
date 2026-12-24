// --schedule-out quotes job and site names that hold a comma, a quote or a line break (RFC 4180),
// so the file reads back with the same rows the plan printed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseCsv } from '../src/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'shift', ...args], { encoding: 'utf8', cwd: ROOT });

test('--schedule-out keeps a job or site name with a comma or a quote in one cell', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-csv-'));
  const slots = path.join(d, 'slots.csv'), jobs = path.join(d, 'jobs.csv'), out = path.join(d, 'schedule.csv');
  // made-up inputs: two sites, two hours; one site and one job have commas, one job has a double quote
  fs.writeFileSync(slots, 'site,hour,free_gpus,price_per_gpu_hour,carbon_g_per_kwh\n"dc1, rack 4",0,8,1.0,300\n"dc1, rack 4",1,8,1.0,300\nneo,0,8,2.0,200\nneo,1,8,2.0,200\n');
  fs.writeFileSync(jobs, 'name,gpu_hours,release,deadline,max_gpus\n"evals, nightly",12,0,2,8\n"say ""hi"" batch",4,0,2,4\n');
  const r = cli(['--slots', slots, '--jobs', jobs, '--schedule-out', out, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const plan = JSON.parse(r.stdout).schedule;
  assert.ok(plan.some(x => x.job === 'evals, nightly') && plan.some(x => x.site === 'dc1, rack 4') && plan.some(x => x.job === 'say "hi" batch'));
  const text = fs.readFileSync(out, 'utf8');
  assert.equal(text.split('\n')[0], 'job,site,hour,gpus');
  assert.match(text, /^"evals, nightly","dc1, rack 4",0,\d+$/m);
  assert.match(text, /^"say ""hi"" batch",/m);
  const back = parseCsv(text);
  assert.deepEqual(back.map(x => Object.keys(x)), plan.map(() => ['job', 'site', 'hour', 'gpus']));
  assert.deepEqual(back, plan.map(x => ({ job: x.job, site: x.site, hour: x.hour, gpus: x.gpus })));
});

test('--schedule-out leaves plain names unquoted, as before', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-csv-')), out = path.join(d, 's.csv');
  const r = cli(['--slots', 'examples/shift-slots.csv', '--jobs', 'examples/shift-jobs.csv', '--schedule-out', out, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const plan = JSON.parse(r.stdout).schedule, text = fs.readFileSync(out, 'utf8');
  assert.ok(!text.includes('"'));
  assert.equal(text, 'job,site,hour,gpus\n' + plan.map(x => `${x.job},${x.site},${x.hour},${x.gpus}`).join('\n') + '\n');
});
