import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeSlots, normalizeJobs, slotCost, plan } from '../src/shift.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'shift', ...args], { encoding: 'utf8', cwd: ROOT });
const slot = (site, hour, free, price, carbon, extra = {}) => Object.assign({ site, hour, free_gpus: free, price_per_gpu_hour: price, carbon_g_per_kwh: carbon }, extra);

test('inputs: slots and jobs, with errors', () => {
  const s = normalizeSlots([slot('a', 0, 4, 2, 300, { pue: 1.1, speed: 2 })]);
  assert.deepEqual(s[0], { site: 'a', hour: 0, free: 4, price: 2, carbon: 300, pue: 1.1, speed: 2 });
  assert.throws(() => normalizeSlots([{ site: 'a', hour: 'x' }]), /bad slot row/);
  const j = normalizeJobs([{ name: 'j', gpu_hours: 10, deadline: 5, sites: 'a|b*' }]);
  assert.deepEqual(j[0], { name: 'j', work: 10, release: 0, deadline: 5, maxGpus: Infinity, sites: ['a', 'b*'] });
  assert.throws(() => normalizeJobs([{ name: 'j', gpu_hours: 10, release: 5, deadline: 5 }]), /bad job/);
});

test('slot costs per unit of work', () => {
  const s = normalizeSlots([slot('a', 0, 1, 4, 500, { pue: 1.2, speed: 2 })])[0];
  assert.equal(slotCost(s, 'cost', 1, 0), 2);
  assert.equal(slotCost(s, 'carbon', 1, 0), 0.3, '1 kW × 1.2 × 500 g/kWh / 2 = 0.3 kg');
  assert.equal(slotCost(s, 'blend', 1, 1000), 2.3);
});

test('jobs move to cheap or clean slots within their window and sites, and late work is reported', () => {
  const slots = normalizeSlots([slot('dirty', 0, 10, 1, 800), slot('dirty', 1, 10, 1, 800), slot('clean', 0, 10, 3, 50), slot('clean', 1, 10, 3, 50), slot('fast', 1, 10, 4, 400, { speed: 4 })]);
  const jobs = normalizeJobs([{ name: 'j', gpu_hours: 15, deadline: 2 }]);
  const cost = plan({ slots, jobs, objective: 'cost' });
  assert.deepEqual(cost.schedule.map(r => r.site), ['dirty', 'dirty'], 'cheapest per unit of work');
  assert.equal(cost.total.usd, 15);
  const carbon = plan({ slots, jobs, objective: 'carbon' });
  assert.ok(carbon.schedule.every(r => r.site === 'clean'));
  assert.ok(carbon.savedKgCO2 > 0);
  const fast = plan({ slots, jobs: normalizeJobs([{ name: 'j', gpu_hours: 15, deadline: 2, sites: 'fast' }]), objective: 'cost' });
  assert.equal(fast.total.gpuHours, 15 / 4, 'a faster GPU does the work in fewer GPU-hours');
  const narrow = plan({ slots, jobs: normalizeJobs([{ name: 'j', gpu_hours: 15, deadline: 2, max_gpus: 2, sites: 'clean' }]), objective: 'cost' });
  assert.equal(narrow.total.shortfall, 11, 'two GPUs for two hours: 4 of 15');
  assert.throws(() => plan({ slots, jobs, objective: 'vibes' }), /objective/);
});

test('jobs compete for capacity: the tight one goes first', () => {
  const slots = normalizeSlots([slot('a', 0, 10, 1, 100), slot('a', 1, 10, 5, 100)]);
  const jobs = normalizeJobs([{ name: 'loose', gpu_hours: 10, deadline: 2 }, { name: 'tight', gpu_hours: 10, deadline: 1 }]);
  const p = plan({ slots, jobs, objective: 'cost' });
  assert.deepEqual(p.schedule.map(r => `${r.job}@${r.hour}`), ['tight@0', 'loose@1']);
  assert.equal(p.total.shortfall, 0);
});

test('the CLI on the example: blend, carbon, a schedule file', () => {
  const r = cli(['--slots', 'examples/shift-slots.csv', '--jobs', 'examples/shift-jobs.csv']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Shifting saves \$538 \(17%\) and adds 0\.06 tCO2e/);
  assert.match(r.stdout, /eu-contracts-batch +150 +0–24 +0–14 +dc1 150/, 'residency: only dc1');
  const c = cli(['--slots', 'examples/shift-slots.csv', '--jobs', 'examples/shift-jobs.csv', '--objective', 'carbon']);
  assert.match(c.stdout, /saves 0\.28 tCO2e \(42%\)/);
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-')), out = path.join(d, 's.csv');
  const j = JSON.parse(cli(['--slots', 'examples/shift-slots.csv', '--jobs', 'examples/shift-jobs.csv', '--schedule-out', out, '--json']).stdout);
  assert.equal(fs.readFileSync(out, 'utf8').split('\n')[0], 'job,site,hour,gpus');
  assert.equal(j.schedule.length, fs.readFileSync(out, 'utf8').trim().split('\n').length - 1);
  const tight = path.join(d, 'j.csv'); fs.writeFileSync(tight, 'name,gpu_hours,release,deadline,sites\nhuge,100000,0,4,*\n');
  assert.match(cli(['--slots', 'examples/shift-slots.csv', '--jobs', tight]).stdout, /would be late/);
  assert.equal(cli(['--slots', 'examples/shift-slots.csv', '--jobs', 'examples/shift-jobs.csv', '--objective', 'x']).status, 2);
  assert.equal(cli(['--slots', 'examples/shift-slots.csv']).status, 2);
});

test('a blank CSV cell in an optional column takes the default, as a left-out column does', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-blank-'));
  const slots = path.join(d, 'slots.csv'), jobs = path.join(d, 'jobs.csv');
  fs.writeFileSync(slots, 'site,hour,free_gpus,price_per_gpu_hour,carbon_g_per_kwh,pue,speed\neast,0,8,2,400,1.3,\nwest,0,8,1.5,100,,1\n');
  fs.writeFileSync(jobs, 'name,gpu_hours,release,deadline,max_gpus,sites\nany,4,0,1,,\nnarrow,4,0,1,2,west\n');
  const r = cli(['--slots', slots, '--jobs', jobs, '--objective', 'cost', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const p = JSON.parse(r.stdout), any = p.perJob.find(j => j.job === 'any');
  assert.equal(any.shortfall, 0, 'no sites given means every site, and no max_gpus means no cap');
  assert.equal(p.total.shortfall, 2, 'narrow: 2 GPUs for 1 hour of its 4 GPU-hours');
  const s = normalizeSlots([slot('a', 0, 1, 1, 100, { pue: '', speed: ' ' })])[0];
  assert.equal(s.pue, 1.2, 'a blank PUE is the default 1.2, not 0 (which would zero the emissions)');
  assert.equal(s.speed, 1);
  assert.deepEqual(normalizeJobs([{ name: 'j', gpu_hours: 1, release: '', deadline: 2, max_gpus: '', sites: '' }])[0],
    { name: 'j', work: 1, release: 0, deadline: 2, maxGpus: Infinity, sites: ['*'] });
  assert.throws(() => normalizeSlots([slot('a', '', 1, 1, 100)]), /bad slot row/, 'a blank hour is an error, not hour 0');
  assert.throws(() => normalizeSlots([{ hour: 0, free_gpus: 1 }]), /bad slot row/, 'a row with no site is an error');
});
