// gpu-health actions execute ID: an ID that runs nothing (a typo, or an action that is not approved) is an error, not a
// quiet exit 0, so a script's `gpu-health actions execute "$ID" && echo done` cannot read a typo as success.
// Before the fix every case below that expects exit 1 exited 0 with only "nothing approved to execute".
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV = Object.assign({}, process.env, { NODE_V8_COVERAGE: fs.mkdtempSync(path.join(os.tmpdir(), 'gh-exec-cov-')) });
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-exec-id-'));
const cli = (args, cwd = TMP) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'gpu-health.mjs'), ...args], { encoding: 'utf8', env: ENV, cwd });
let demo;
// a fresh copy of the demo's state for each test, so one test's dry-runs and audit lines never reach another's
const state = name => { const d = path.join(TMP, name); fs.cpSync(path.join(TMP, 'demo', 'state'), d, { recursive: true }); return ['--state', d]; };
const actions = st => JSON.parse(fs.readFileSync(path.join(st[1], 'actions.json'), 'utf8')).actions;

before(() => {
  const r = cli(['demo', '--out', 'demo', '--json']);
  assert.equal(r.status, 0, r.stderr);
  demo = JSON.parse(r.stdout);
});
const approved = () => demo.openActions.find(a => a.status === 'approved' && a.kind === 'quarantine').id;
const proposed = () => demo.openActions.find(a => a.status === 'proposed').id;

test('an id that names no action exits 1 and says so', () => {
  const st = state('typo');
  const r = cli(['actions', 'execute', 'quarantine:n9/9', ...st]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /nothing ran for quarantine:n9\/9: no action has that id/);
  assert.doesNotMatch(r.stdout, /DRY-RUN|DONE/);
});

test('--json lists the id under unmatched and exits 1', () => {
  const st = state('typo-json');
  const r = cli(['actions', 'execute', 'quarantine:n9/9', ...st, '--json']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.executed, []);
  assert.deepEqual(out.unmatched, [{ id: 'quarantine:n9/9', reason: 'no action has that id' }]);
});

test('an action that is proposed, not approved, exits 1 with its status and stays proposed', () => {
  const st = state('proposed'), id = proposed();
  const r = cli(['actions', 'execute', id, ...st]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(r.stderr.includes(`nothing ran for ${id}: ${id} is proposed, not approved`), r.stderr);
  assert.equal(actions(st).find(a => a.id === id).status, 'proposed');
});

test('a good id beside a typo still runs, and the command exits 1 for the typo', () => {
  const st = state('mixed'), id = approved();
  const r = cli(['actions', 'execute', id, 'quarantine:n9/9', ...st, '--json']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.executed.map(e => [e.id, e.outcome]), [[id, 'dry-run']]);
  assert.deepEqual(out.unmatched.map(u => u.id), ['quarantine:n9/9']);
});

test('unchanged: a known approved id, a kind on its own and no id at all exit 0', () => {
  const st = state('ok');
  const one = cli(['actions', 'execute', approved(), ...st, '--json']);
  assert.equal(one.status, 0, one.stdout + one.stderr);
  assert.equal(JSON.parse(one.stdout).unmatched, undefined);
  const kind = cli(['actions', 'execute', 'quarantine', ...st]);
  assert.equal(kind.status, 0, kind.stdout + kind.stderr);
  assert.match(kind.stdout, /DRY-RUN {2}quarantine:/);
  const all = cli(['actions', 'execute', ...st]);
  assert.equal(all.status, 0, all.stdout + all.stderr);
  // an empty queue with no id named is still not an error: there was nothing to run
  const empty = path.join(TMP, 'empty');
  fs.mkdirSync(empty);
  const none = cli(['actions', 'execute', '--state', empty]);
  assert.equal(none.status, 0, none.stdout + none.stderr);
  assert.match(none.stdout, /nothing approved to execute/);
});
