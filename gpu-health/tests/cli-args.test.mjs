// The CLI reads `--flag=value` as `--flag value`, refuses a flag it doesn't know and a value flag with no value, and
// never lets a flag that takes no value (--json, --fail, --live ...) eat the next argument. Before, `--state=DIR` was
// stored under the key "state=DIR" and never read, so `actions list --state=DIR` listed ./gpu-health-state (made empty
// on the spot) and said "no actions"; a misspelt flag was dropped the same way; and `--json` took the next argument as
// its value, so `gpu-health --json actions list` lost the command.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../tools/gpu-health.mjs', import.meta.url));
const FX = fileURLToPath(new URL('./fixtures/metrics-lint/', import.meta.url));
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-args-'));
const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', cwd });
const json = (...a) => { const r = run(...a); assert.equal(r.status, 0, r.stderr + r.stdout); return JSON.parse(r.stdout); };
// a fixed --now keeps the demo's window, and so its actions, the same on every run
const demo = json('demo', '--out', 'd', '--now', '1765000000', '--json'), state = path.join(cwd, 'd', 'state');
const usage = (re, ...a) => { const r = run(...a); assert.equal(r.status, 2, `${a.join(' ')}: ${r.stderr}${r.stdout}`); assert.match(r.stderr + r.stdout, re); return r; };

test('--state=DIR reads DIR, as --state DIR does, and makes no ./gpu-health-state', () => {
  const spaced = json('actions', 'list', '--status', 'all', '--state', state, '--json');
  assert.ok(spaced.actions.length > 0);
  assert.deepEqual(json('actions', 'list', '--status=all', `--state=${state}`, '--json'), spaced);
  assert.ok(!fs.existsSync(path.join(cwd, 'gpu-health-state')), 'the default state folder was not read or made');
});

test('--by=NAME names the approver', () => {
  const id = demo.openActions.find(a => a.status === 'proposed' && a.kind === 'scale-in').id;
  const ap = json('actions', 'approve', id, '--by=alice', `--state=${state}`, '--json');
  assert.equal(ap.approved[0].approvedBy, 'alice');
});

test('a value keeps every = after the first', () => {
  const id = demo.openActions.find(a => a.status === 'proposed' && a.kind !== 'scale-in').id;
  const rj = json('actions', 'reject', id, '--by=bob', '--reason=wait=after the freeze', `--state=${state}`, '--json');
  assert.equal(rj.rejected.rejectReason, 'wait=after the freeze'); assert.equal(rj.rejected.rejectedBy, 'bob');
});

test('an unknown or misspelt flag is refused, naming it, not dropped', () => {
  usage(/unknown flag --stat\b/, 'actions', 'list', '--stat', state);
  usage(/unknown flag --stat\b/, 'actions', 'list', `--stat=${state}`);
  const r = usage(/^/, 'actions', 'list', '--state', state, '--bye', 'alice', '--json');
  assert.match(JSON.parse(r.stdout).error, /unknown flag --bye/, 'one JSON error object under --json');
  assert.ok(!fs.existsSync(path.join(cwd, 'gpu-health-state')));
});

test('a value flag with no value is refused, not read as unset', () => {
  usage(/--state needs a value/, 'actions', 'list', '--state');
  usage(/--state needs a value/, 'actions', 'list', '--state=');
  usage(/--by needs a value/, 'actions', 'reject', 'x', '--by', '--state', state);
});

test('a flag that takes no value never eats the next argument', () => {
  assert.ok(json('--json', 'actions', 'list', '--status', 'all', '--state', state).actions.length > 0, 'the command after --json is still the command');
  usage(/--json takes no value/, 'actions', 'list', '--state', state, '--json=yes');
  usage(/--fail takes no value/, 'fabric', 'x', '--fail=1');
});

test('--scrape=F is read, and --scrape may still repeat', () => {
  const d = path.join(FX, 'dcgm-dashboard.json'), a = path.join(FX, 'dcgm-exporter-4.10.prom'), b = path.join(FX, 'dynamo-frontend.prom');
  assert.equal(json('metrics-lint', d, `--scrape=${a}`, '--json').summary.scrapes, 1);
  assert.equal(json('metrics-lint', d, `--scrape=${a}`, '--scrape', b, '--json').summary.scrapes, 2);
  assert.equal(json('metrics-lint', d, '--scrape', `${a},${b}`, '--json').summary.scrapes, 2);
});

test('--help still prints the usage, whatever else is on the line', () => {
  assert.match(run('actions', '--help').stdout, /^gpu-health — GPU health/);
  assert.match(run('--help', '--nope').stdout, /^gpu-health — GPU health/);
});
