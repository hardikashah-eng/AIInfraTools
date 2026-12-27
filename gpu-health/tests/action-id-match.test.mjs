// An action id given to `actions execute`, `actions approve`, the approval page's Run button or the fleetops agent
// names that action (and its re-queued instances, ID#2, ID#3…), never an id that only shares its first characters.
// Before the fix, executing reclaim-idle:job-1 also deleted job-10's pod, and the page's Run button for job-1
// answered with job-10's result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { Store } from '../src/actions.mjs';
import { createServer } from '../src/server.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gh-idm-'));
const CLI = fileURLToPath(new URL('../tools/gpu-health.mjs', import.meta.url));
const ENV = Object.assign({}, process.env, { NODE_V8_COVERAGE: fs.mkdtempSync(path.join(os.tmpdir(), 'gh-idm-cov-')) });
const cfg = loadConfig({});
// the approval page runs at the wall clock, and a disruptive action older than an hour is refused, so queue it now
const NOW = Math.floor(Date.now() / 1000);
const idle = (job, severity = 'low') => ({ id: `reclaim-idle:${job}`, kind: 'reclaim-idle', job, target: job, params: { namespace: 'ml' }, reason: `${job} idle`, severity, mode: 'approve' });

// job-1 and job-10 (plus job-11) both approved: the ids share a beginning, nothing else
function queue(dir, jobs = ['job-1', 'job-10', 'job-11'], severity = {}) {
  const st = new Store(dir);
  st.merge(jobs.map(j => idle(j, severity[j])), cfg, NOW);
  for (const j of jobs) st.approve(`reclaim-idle:${j}`, 'alice', NOW, { cfg });
  return st;
}

test('execute with one id runs that action only, not every id that begins with it', async () => {
  const st = queue(tmp());
  const res = await st.execute(cfg, { ids: ['reclaim-idle:job-1'], now: NOW });
  assert.deepEqual(res.map(r => r.id), ['reclaim-idle:job-1']);
  assert.deepEqual(res[0].commands, [['kubectl', '-n', 'ml', 'delete', 'pod', 'job-1', '--wait=false']]);
});

test('a live run leaves the other approved actions approved', async () => {
  const st = queue(tmp()), calls = [];
  const live = loadConfig({ policy: { dryRun: false } });
  await st.execute(live, { ids: ['reclaim-idle:job-1'], live: true, now: NOW, runner: argv => { calls.push(argv); return { code: 0, out: '' }; } });
  assert.deepEqual(calls.map(c => c[5]), ['job-1']);
  assert.equal(st.get('reclaim-idle:job-1').status, 'executed');
  assert.equal(st.get('reclaim-idle:job-10').status, 'approved');
  assert.equal(st.get('reclaim-idle:job-11').status, 'approved');
});

test('the base id still reaches its re-queued instance (ID#2)', async () => {
  const dir = tmp(), st = new Store(dir);
  st.data.actions.push(Object.assign(idle('job-1'), { status: 'executed', executedAt: 0, updatedAt: 0 }));
  st.data.actions.push(Object.assign(idle('job-1'), { id: 'reclaim-idle:job-1#2', status: 'approved', approvedBy: 'alice', analyzedAt: NOW, updatedAt: NOW }));
  st.data.actions.push(Object.assign(idle('job-10'), { status: 'approved', approvedBy: 'alice', analyzedAt: NOW, updatedAt: NOW }));
  const res = await st.execute(cfg, { ids: ['reclaim-idle:job-1'], now: NOW });
  assert.deepEqual(res.map(r => r.id), ['reclaim-idle:job-1#2']);
});

test('approve with an id that is only the beginning of another approves nothing', () => {
  const st = new Store(tmp());
  st.merge([idle('job-10')], cfg, NOW);
  assert.equal(st.get('reclaim-idle:job-1'), undefined);
  assert.throws(() => st.approve('reclaim-idle:job-1', 'alice', NOW, { cfg }), /no action reclaim-idle:job-1/);
  assert.equal(st.get('reclaim-idle:job-10').status, 'proposed');
});

test('a shorter id up to a separator still names the actions under it, unless an action has that id', async () => {
  const st = new Store(tmp());
  const swap = (node, gpu) => ({ id: `swap-at-checkpoint:train-llm@${node}/${gpu}`, kind: 'swap-at-checkpoint', job: 'train-llm', node, gpu, target: `train-llm@${node}/${gpu}`, params: { namespace: 'ml' }, reason: 'r', mode: 'approve' });
  st.merge([swap('n1', '3'), Object.assign(swap('n2', '0'), { id: 'swap-at-checkpoint:train-llm2@n2/0', job: 'train-llm2', target: 'train-llm2@n2/0' })], cfg, NOW);
  assert.equal(st.approve('swap-at-checkpoint:train-llm', 'alice', NOW, { cfg }).id, 'swap-at-checkpoint:train-llm@n1/3');
  assert.equal(st.get('swap-at-checkpoint:train-llm2@n2/0').status, 'proposed');
  // a kind alone still selects every approved action of that kind
  const q = queue(tmp());
  assert.deepEqual((await q.execute(cfg, { ids: ['reclaim-idle'], now: NOW })).map(r => r.id).sort(), ['reclaim-idle:job-1', 'reclaim-idle:job-10', 'reclaim-idle:job-11']);
  // a whole id never reaches past itself: a node-level action is not its devices' actions
  const ext = new Store(tmp());
  for (const t of ['n1', 'n1/3']) ext.data.actions.push({ id: `exporter-check:${t}`, kind: 'exporter-check', node: 'n1', target: t, status: 'approved', approvedBy: 'policy', reason: 'r', severity: 'medium', analyzedAt: NOW, updatedAt: NOW });
  assert.deepEqual((await ext.execute(cfg, { ids: ['exporter-check:n1'], now: NOW })).map(r => r.id), ['exporter-check:n1']);
});

test('CLI: actions execute ID prints one dry run', () => {
  const dir = tmp();
  queue(dir);
  const r = spawnSync(process.execPath, [CLI, 'actions', 'execute', 'reclaim-idle:job-1', '--state', dir, '--now', String(NOW), '--json'], { encoding: 'utf8', env: ENV });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).executed.map(x => x.id), ['reclaim-idle:job-1']);
});

test('approval page: Run on one action runs and answers for that action', async () => {
  const dir = tmp();
  // job-10 is high severity, so it would be run first and its result returned for job-1's button
  queue(dir, ['job-1', 'job-10'], { 'job-10': 'high' });
  const srv = createServer({ stateDir: dir, cfg, tokens: { named: [{ name: 'alice', token: 't-a' }], shared: null } });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/actions/${encodeURIComponent('reclaim-idle:job-1')}/execute`,
      { method: 'POST', headers: { authorization: 'Bearer t-a', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.id, 'reclaim-idle:job-1');
    assert.deepEqual(body.commands, [['kubectl', '-n', 'ml', 'delete', 'pod', 'job-1', '--wait=false']]);
    const ran = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(e => e.event === 'dry-run');
    assert.deepEqual(ran.map(e => e.id), ['reclaim-idle:job-1']);
  } finally { srv.close(); }
});
