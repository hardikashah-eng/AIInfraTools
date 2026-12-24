// inference shift: a job's `sites` given as a JSON or YAML list is read as that list of site patterns.
// Before, String() joined the list into "a,b", one pattern no site matched, so every job with two or more allowed
// sites ran nowhere and all its work was reported late while GPUs sat free.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeSlots, normalizeJobs, plan } from '../src/shift.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SLOTS = path.join(ROOT, 'examples', 'shift-slots.csv');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'shift', ...args], { encoding: 'utf8', cwd: ROOT });
const job = sites => ({ name: 'eu-batch', gpu_hours: 150, release: 0, deadline: 24, max_gpus: 16, sites });

test('a list of sites is a list of patterns, the same as the |-separated cell', () => {
  assert.deepEqual(normalizeJobs([job(['dc1', 'neocloud-*'])])[0].sites, ['dc1', 'neocloud-*']);
  assert.deepEqual(normalizeJobs([job('dc1|neocloud-*')])[0].sites, ['dc1', 'neocloud-*'], 'the CSV form is unchanged');
  assert.deepEqual(normalizeJobs([job(['dc1|dc2', 'neocloud-*'])])[0].sites, ['dc1', 'dc2', 'neocloud-*'], 'an item may itself be |-separated');
  assert.deepEqual(normalizeJobs([job(['dc1'])])[0].sites, ['dc1']);
  assert.deepEqual(normalizeJobs([job(null)])[0].sites, ['*'], 'null is left out: every site');
});

test('a job allowed on two sites runs on them, not nowhere', () => {
  const slots = normalizeSlots([
    { site: 'a', hour: 0, free_gpus: 4, price_per_gpu_hour: 1, carbon_g_per_kwh: 100 },
    { site: 'b', hour: 0, free_gpus: 4, price_per_gpu_hour: 2, carbon_g_per_kwh: 100 },
    { site: 'c', hour: 0, free_gpus: 4, price_per_gpu_hour: 0.1, carbon_g_per_kwh: 100 },
  ]);
  const p = plan({ slots, jobs: normalizeJobs([{ name: 'j', gpu_hours: 6, deadline: 1, sites: ['a', 'b'] }]), objective: 'cost' });
  assert.equal(p.total.shortfall, 0);
  assert.deepEqual(p.perJob[0].sites, { a: 4, b: 2 }, 'the cheap site c is not allowed');
});

test('an empty list or an item that is not a name is an error, not a job that runs nowhere or everywhere', () => {
  for (const bad of [[], [''], [{ site: 'dc1' }], ['dc1', null], true]) {
    assert.throws(() => normalizeJobs([job(bad)]), /bad job .*sites/, JSON.stringify(bad));
  }
});

test('aiinfra inference shift: a JSON or YAML jobs file with a sites list plans like the CSV', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-sites-'));
  try {
    const csv = path.join(dir, 'jobs.csv'), json = path.join(dir, 'jobs.json'), yaml = path.join(dir, 'jobs.yaml');
    fs.writeFileSync(csv, 'name,gpu_hours,release,deadline,max_gpus,sites\neu-batch,150,0,24,16,dc1|neocloud-west\n');
    fs.writeFileSync(json, JSON.stringify([job(['dc1', 'neocloud-west'])]));
    fs.writeFileSync(yaml, '- name: eu-batch\n  gpu_hours: 150\n  release: 0\n  deadline: 24\n  max_gpus: 16\n  sites: [dc1, neocloud-west]\n');
    const out = f => { const r = cli(['--slots', SLOTS, '--jobs', f, '--json']); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
    const want = out(csv);
    assert.equal(want.total.shortfall, 0);
    assert.ok(want.total.gpuHours > 0);
    for (const f of [json, yaml]) {
      const got = out(f);
      assert.equal(got.total.shortfall, 0, `${path.basename(f)}: no work late`);
      assert.deepEqual(got.perJob, want.perJob, `${path.basename(f)}: the same plan as the CSV`);
      assert.deepEqual(got.schedule, want.schedule);
    }
    fs.writeFileSync(json, JSON.stringify([job([])]));
    const r = cli(['--slots', SLOTS, '--jobs', json]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /bad job .*sites/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
