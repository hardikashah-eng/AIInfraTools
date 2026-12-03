import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalize, scenarios, evaluate, repair, analyse } from '../src/survive.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'survive', ...args], { encoding: 'utf8', cwd: ROOT });
const fleet = {
  models: {
    m: { demand_rps: 20, deployments: [
      { name: 'a1', site: 'a', zone: 'a/1', replicas: 2, rps: 6, cost_per_hour: 5 },
      { name: 'a2', site: 'a', zone: 'a/2', replicas: 1, rps: 6, cost_per_hour: 5 },
      { name: 'b', site: 'b', provider: 'cloud', replicas: 1, rps: 6, cost_per_hour: 12 },
      { name: 'api', site: 'api', provider: 'api', kind: 'api', rps: 4 }] },
  },
};

test('inputs and scenarios: sites, zones, providers, listed ones, duplicates merged', () => {
  const ms = normalize(fleet);
  assert.equal(ms[0].deployments[3].scalable, false, 'an API is not scalable');
  const s = scenarios(ms, [{ name: 'a feed', down: ['zone:a/1', 'zone:a/2'] }, { down: ['site:b', 'site:api'] }]);
  assert.deepEqual(s.map(x => x.name), ['all up', 'site a down', 'site api down', 'site b down', 'zone a/1 down', 'zone a/2 down', 'site:b + site:api']);
  assert.throws(() => normalize({}), /no models/);
  assert.throws(() => normalize({ models: { x: { demand_rps: 'n' } } }), /demand_rps/);
  assert.throws(() => normalize({ models: { x: { demand_rps: 1, deployments: [{ rps: 0 }] } } }), /rps must be positive/);
  assert.throws(() => normalize({ models: { x: { demand_rps: 1 } } }), /no deployments/);
  assert.throws(() => scenarios(ms, [{ name: 'x' }]), /needs down/);
});

test('capacity left per scenario', () => {
  const ms = normalize(fleet), rows = evaluate(ms, scenarios(ms));
  const at = n => rows.find(r => r.scenario === n);
  assert.equal(at('all up').capacity, 28); assert.ok(at('all up').ok);
  assert.equal(at('site a down').capacity, 10); assert.equal(at('site a down').shortfall, 10);
  assert.equal(at('zone a/1 down').capacity, 16);
});

test('repair adds the cheapest replicas that survive each short scenario', () => {
  const ms = normalize(fleet), s = scenarios(ms);
  const r = repair(ms, s);
  // site a down: 10 short, only b can grow there (12/h for 6 req/s): +2 at b; zone a/1 down then has 28 ≥ 20
  assert.deepEqual(r.adds.map(a => [a.deployment, a.replicas]), [['b', 2]]);
  assert.ok(r.after.every(x => x.ok));
  assert.equal(ms[0].deployments.find(d => d.name === 'b').replicas, 1, 'the input is not changed');
  const lone = normalize({ models: { e: { demand_rps: 10, deployments: [{ name: 'x', site: 's', replicas: 2, rps: 10 }] } } });
  const u = repair(lone, scenarios(lone));
  assert.equal(u.unfixable.length, 1); assert.equal(u.adds.length, 0);
});

test('the analysis names each model\'s worst case', () => {
  const a = analyse(fleet);
  assert.deepEqual(a.worst[0], { model: 'm', demand: 20, worstScenario: 'site a down', capacityLeft: 10, shortfall: 10 });
  assert.equal(a.addedPerMonth, 2 * 12 * 730);
});

test('the CLI on the example, as a CI gate', () => {
  const r = cli(['--fleet', 'examples/survive-fleet.yaml']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /chat-70b +40\.0 +site dc1 down +23\.0 +17\.0/);
  assert.match(r.stdout, /Cheapest fix: \+3 chat-70b at neocloud/);
  assert.match(r.stdout, /can't fix embed for "site dc1 down"/);
  assert.equal(cli(['--fleet', 'examples/survive-fleet.yaml', '--fail']).status, 3);
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'surv-')), f = path.join(d, 'f.json');
  fs.writeFileSync(f, JSON.stringify({ models: { m: { demand_rps: 5, deployments: [{ site: 'a', rps: 5 }, { site: 'b', rps: 5 }] } } }));
  assert.equal(cli(['--fleet', f, '--fail']).status, 0);
  assert.match(cli(['--fleet', f]).stdout, /every model carries its peak in every scenario/);
  assert.equal(JSON.parse(cli(['--fleet', f, '--json']).stdout).failing, 0);
  assert.equal(cli([]).status, 2);
});
