// `exit` plans adds per deployment entry, not per name: a deployment and an alternative (or two deployments) of one
// model may share a name (`vllm` at two sites) and still differ in site, provider and lead time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { exitReadiness } from '../src/exit.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'exit', ...args], { encoding: 'utf8', cwd: ROOT });
const P = (r, p) => r.providers.find(x => x.provider === p);

// every number is made up for the test: 10 req/s per replica, a 30-day notice, lead times of 5 and 90 days
const fleet = () => ({
  providers: { nc: { notice_days: 30 } },
  models: {
    chat: {
      demand_rps: 100,
      deployments: [
        { name: 'vllm', site: 'a', provider: 'nc', replicas: 10, rps: 10, cost_per_hour: 2 },
        { name: 'vllm', site: 'b', provider: 'self', replicas: 0, rps: 10, cost_per_hour: 3, lead_time_days: 5, max_replicas: 5 },
      ],
      alternatives: [{ name: 'vllm', site: 'c', provider: 'other', rps: 10, cost_per_hour: 4, lead_time_days: 90 }],
    },
  },
});

test('a deployment and an alternative with the same name are two adds, each with its own site and lead time', () => {
  const p = P(exitReadiness(fleet()), 'nc');
  assert.deepEqual(p.models[0].adds.map(a => [a.deployment, a.site, a.provider, a.alternative, a.replicas, a.leadTimeDays]),
    [['vllm', 'b', 'self', false, 5, 5], ['vllm', 'c', 'other', true, 5, 90]]);
  assert.equal(p.maxLeadTimeDays, 90);
  assert.equal(p.gapDays, 60);
  assert.equal(p.verdict, 'at-risk', 'the 90-day alternative does not fit a 30-day notice');
  assert.match(p.reasons.join(' '), /90 days against a 30-day notice: 60 days short/);
  assert.equal(p.models[0].addedPerMonth, (5 * 3 + 5 * 4) * 730);
});

test('two existing deployments with the same name are two adds', () => {
  const f = fleet();
  f.models.chat.alternatives = [];
  f.models.chat.deployments.push({ name: 'vllm', site: 'd', provider: 'self', replicas: 0, rps: 10, cost_per_hour: 3.5, lead_time_days: 45 });
  const p = P(exitReadiness(f), 'nc');
  assert.deepEqual(p.models[0].adds.map(a => [a.site, a.replicas, a.leadTimeDays]), [['b', 5, 5], ['d', 5, 45]]);
  assert.equal(p.verdict, 'at-risk');
  assert.equal(p.maxLeadTimeDays, 45);
});

test('an unknown lead time is named with its site when the name repeats', () => {
  const f = fleet();
  delete f.models.chat.alternatives[0].lead_time_days;
  const p = P(exitReadiness(f), 'nc');
  assert.equal(p.verdict, 'at-risk');
  assert.match(p.reasons.join(' '), /lead time of vllm@c is unknown/);
});

test('CLI: the text names each add by site when names repeat, and --fail exits 3', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exit-names-'));
  const file = path.join(dir, 'fleet.json');
  fs.writeFileSync(file, JSON.stringify(fleet()));
  const t = cli(['--fleet', file, '--fail']);
  assert.equal(t.status, 3, t.stderr);
  assert.match(t.stdout, /add \+5 × vllm@b \(5 d\), new 5 × vllm@c \(90 d\)/);
  assert.match(t.stdout, /nc +! at-risk/);
  fs.rmSync(dir, { recursive: true, force: true });
});
