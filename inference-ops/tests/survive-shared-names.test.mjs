// Two models may each name a deployment "primary" or "backup". survive merged scenarios that took down deployments
// with the same names, so "site dc2 down" was dropped as a copy of "site dc1 down" even though it takes down other
// deployments, and a model that falls short only when dc2 is down passed the --fail gate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalize, scenarios, analyse } from '../src/survive.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'survive', ...args], { encoding: 'utf8', cwd: ROOT });

// chat carries its peak with either site down; embed has 8 of 20 req/s left when dc2 is down
const fleet = {
  models: {
    chat: { demand_rps: 10, deployments: [
      { name: 'primary', site: 'dc1', replicas: 2, rps: 8, cost_per_hour: 6 },
      { name: 'backup', site: 'dc2', replicas: 2, rps: 8, cost_per_hour: 6 }] },
    embed: { demand_rps: 20, deployments: [
      { name: 'primary', site: 'dc2', replicas: 3, rps: 8, cost_per_hour: 1 },
      { name: 'backup', site: 'dc1', replicas: 1, rps: 8, cost_per_hour: 1 }] },
  },
};

test('scenarios that take down different deployments with the same names are both kept', () => {
  assert.deepEqual(scenarios(normalize(fleet)).map(s => s.name), ['all up', 'site dc1 down', 'site dc2 down']);
});

test('scenarios that take down the same deployments are still merged', () => {
  const ms = normalize({ models: { m: { demand_rps: 1, deployments: [
    { name: 'primary', site: 'dc1', replicas: 1, rps: 2 },
    { name: 'api', site: 'api', provider: 'api', kind: 'api', rps: 2 }] } } });
  assert.deepEqual(scenarios(ms).map(s => s.name), ['all up', 'site api down', 'site dc1 down']);
});

test('the model short only when dc2 is down is reported and repaired', () => {
  const a = analyse(fleet);
  assert.deepEqual(a.worst.find(w => w.model === 'embed'), { model: 'embed', demand: 20, worstScenario: 'site dc2 down', capacityLeft: 8, shortfall: 12 });
  assert.equal(a.failing, 1);
  assert.deepEqual(a.repair.adds.map(x => [x.model, x.deployment, x.replicas]), [['embed', 'backup', 2]]);
  assert.ok(a.repair.after.every(r => r.ok));
});

test('the CLI gate fails on it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'survive-names-'));
  const f = path.join(dir, 'fleet.json');
  fs.writeFileSync(f, JSON.stringify(fleet));
  const r = cli(['--fleet', f, '--fail']);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /Failure domains: 2 scenarios × 2 models; 1 leave a model short/);
  assert.match(r.stdout, /site dc2 down: embed has 8\.0 of 20\.0 req\/s/);
  fs.rmSync(dir, { recursive: true, force: true });
});
