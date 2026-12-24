// One model may list two deployments with the same name at two sites (a `vllm` pool in dc1 and one in dc2). survive's
// repair kept its adds by model and deployment name, so replicas added to both pools were merged into one line with
// the first pool's site: "+2 at vllm, site dc2", which does not survive "site dc2 down", with dc1's cost folded in.
// The figures below are illustrative inputs, not measurements.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalize, scenarios, repair, analyse } from '../src/survive.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'survive', ...args], { encoding: 'utf8', cwd: ROOT });

// chat has 10 of 15 req/s left with either site down; the cheapest fix is one replica in each pool.
// embed's deployments have distinct names so that "site dc1 down" and "site dc2 down" stay two scenarios on main.
const fleet = {
  models: {
    chat: { demand_rps: 15, deployments: [
      { name: 'vllm', site: 'dc1', replicas: 1, rps: 10, cost_per_hour: 4 },
      { name: 'vllm', site: 'dc2', replicas: 1, rps: 10, cost_per_hour: 2 }] },
    embed: { demand_rps: 5, deployments: [
      { name: 'tei-a', site: 'dc2', replicas: 1, rps: 10, cost_per_hour: 1 },
      { name: 'tei-b', site: 'dc1', replicas: 1, rps: 10, cost_per_hour: 1 }] },
  },
};

test('adds to two same-named deployments are kept apart, each with its own site and cost', () => {
  const ms = normalize(fleet), s = scenarios(ms);
  assert.deepEqual(s.map(x => x.name), ['all up', 'site dc1 down', 'site dc2 down']);
  const r = repair(ms, s);
  assert.deepEqual(r.adds, [
    { model: 'chat', deployment: 'vllm', site: 'dc2', replicas: 1, costPerHour: 2 },
    { model: 'chat', deployment: 'vllm', site: 'dc1', replicas: 1, costPerHour: 4 }]);
  assert.ok(r.after.every(x => x.ok));
});

test('the analysis reports one add per pool, so each short site has its fix at the other one', () => {
  const a = analyse(fleet);
  assert.deepEqual(a.rows.filter(r => !r.ok).map(r => r.scenario), ['site dc1 down', 'site dc2 down']);
  assert.deepEqual(a.repair.adds.map(x => [x.site, x.replicas]).sort(), [['dc1', 1], ['dc2', 1]]);
  assert.equal(a.addedPerMonth, (2 + 4) * 730);
});

test('the CLI names the site of each same-named add', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'survive-same-name-'));
  const f = path.join(dir, 'fleet.json');
  fs.writeFileSync(f, JSON.stringify(fleet));
  const r = cli(['--fleet', f]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Cheapest fix: \+1 chat at vllm \(dc2\), \+1 chat at vllm \(dc1\) /);
  fs.rmSync(dir, { recursive: true, force: true });
});
