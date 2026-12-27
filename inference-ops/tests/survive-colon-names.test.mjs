// A site, zone or provider name with a colon in it ("colo:sjc1", "aws:us-east-1a") is a whole name: its failure
// scenario takes those deployments down. Splitting "site:colo:sjc1" at every colon compared the site to "colo", so the
// scenario took nothing down, was merged into "all up" and dropped, and the report said the fleet survived.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalize, scenarios, evaluate, analyse } from '../src/survive.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'survive', ...args], { encoding: 'utf8', cwd: ROOT });

// 5 replicas × 8 req/s in one colocation site (two rows), 1 × 8 at a neocloud; peak 30 req/s
const fleet = {
  models: {
    'chat-70b': { demand_rps: 30, deployments: [
      { name: 'sjc-a', site: 'colo:sjc1', zone: 'colo:sjc1/row-a', replicas: 3, rps: 8, cost_per_hour: 6.4 },
      { name: 'sjc-b', site: 'colo:sjc1', zone: 'colo:sjc1/row-b', replicas: 2, rps: 8, cost_per_hour: 6.4 },
      { name: 'neo', site: 'neocloud-west', provider: 'neocloud', replicas: 1, rps: 8, cost_per_hour: 9.96 }] },
  },
};

test('a site or zone with a colon in its name gets its own scenario, with its deployments down', () => {
  const ms = normalize(fleet), s = scenarios(ms);
  assert.deepEqual(s.map(x => x.name), ['all up', 'site colo:sjc1 down', 'site neocloud-west down', 'zone colo:sjc1/row-a down', 'zone colo:sjc1/row-b down']);
  const rows = evaluate(ms, s), at = n => rows.find(r => r.scenario === n);
  assert.equal(at('site colo:sjc1 down').capacity, 8);
  assert.equal(at('site colo:sjc1 down').shortfall, 22);
  assert.equal(at('zone colo:sjc1/row-a down').capacity, 24);
});

test('a listed scenario names a colon-holding zone or provider in full', () => {
  const ms = normalize({ models: { m: { demand_rps: 10, deployments: [
    { name: 'x', site: 's1', zone: 'aws:us-east-1a', provider: 'aws:prod', rps: 10 },
    { name: 'y', site: 's2', zone: 'aws:us-east-1b', provider: 'aws:prod', rps: 10 }] } } });
  const rows = evaluate(ms, [{ name: 'feed', down: ['zone:aws:us-east-1a', 'zone:aws:us-east-1b'] }, { name: 'acct', down: ['provider:aws:prod'] }]);
  assert.deepEqual(rows.map(r => [r.scenario, r.capacity]), [['feed', 0], ['acct', 0]]);
});

test('the analysis reports the colon-named site as the worst case', () => {
  const a = analyse(fleet);
  assert.equal(a.worst[0].worstScenario, 'site colo:sjc1 down');
  assert.equal(a.worst[0].shortfall, 22);
  assert.equal(a.failing, 2);
});

test('the CLI fails the CI gate when the colon-named site going down leaves a model short', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'surv-colon-')), f = path.join(d, 'fleet.json');
  fs.writeFileSync(f, JSON.stringify(fleet));
  const r = cli(['--fleet', f, '--fail']);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /chat-70b +30\.0 +site colo:sjc1 down +8\.0 +22\.0/);
  assert.doesNotMatch(r.stdout, /every model carries its peak/);
  fs.rmSync(d, { recursive: true, force: true });
});
