// fleetops goodput, sdc and tune: a --days, --from, --to, --split, --at, --before or --after they can't read is a usage
// error (exit 2) naming the flag, not a report with exit 0. Before, --days abc made the window start at NaN, so
// goodput --json reported no jobs and goodput null for a week of training in the store, and tune --json saved an
// empty recommendation list over the last real one. The store is the demo week (`fleetops demo --training`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetops-training-flags-')), store = path.join(dir, 'store');
const run = a => spawnSync(process.execPath, [CLI, ...a, '--store', store], { encoding: 'utf8' });
const demo = run(['demo', '--training', '--json']);
const refused = (r, re, what) => {
  assert.equal(r.status, 2, `${what}: exit ${r.status}, stdout ${r.stdout.slice(0, 200)}`);
  assert.match(r.stderr, re, what);
  assert.equal(r.stdout, '', what);
};

test('goodput: a --days it cannot read is exit 2 naming the flag, not an empty week with exit 0', () => {
  assert.equal(demo.status, 0, demo.stderr);
  const ok = run(['goodput', '--days', '7', '--json']);
  assert.equal(ok.status, 0, ok.stderr);
  const g = JSON.parse(ok.stdout).goodput;
  assert.equal(g.jobs.length, 3);
  assert.ok(g.fleet.totalGpuHours > 0);
  for (const v of ['abc', '0', '-3', '', '7 days', '1e2']) refused(run(['goodput', '--days', v]), /^fleetops goodput: --days takes a number of days above 0/, `--days ${JSON.stringify(v)}`);
  const bare = run(['goodput', '--json', '--days']);
  assert.equal(bare.status, 2);
  assert.match(JSON.parse(bare.stdout).error, /^fleetops goodput: --days .*\(no value\)/);
  // half a day is a usable window
  assert.equal(run(['goodput', '--days', '0.5', '--json']).status, 0);
});

test('goodput: --from or --to junk, and a --from after the window ends, are exit 2, not the default window', () => {
  refused(run(['goodput', '--to', 'yesterday']), /^fleetops goodput: --to takes a time .*got "yesterday"/, '--to yesterday');
  refused(run(['goodput', '--from', 'junk']), /^fleetops goodput: --from takes a time/, '--from junk');
  refused(run(['goodput', '--from', '2099-01-01']), /^fleetops goodput: --from 2099-01-01T00:00:00Z is not before the window's end/, '--from in the future');
  const w = JSON.parse(run(['goodput', '--from', '2026-12-01', '--to', '2026-12-02', '--json']).stdout).goodput.window;
  assert.deepEqual(w, { from: Date.UTC(2026, 11, 1) / 1000, to: Date.UTC(2026, 11, 2) / 1000 });
});

test('sdc and tune: a --days it cannot read is exit 2; tune keeps its last recommendations', () => {
  refused(run(['sdc', '--days', 'abc']), /^fleetops sdc: --days takes/, 'sdc --days abc');
  refused(run(['sdc', '--to', 'soon']), /^fleetops sdc: --to takes a time/, 'sdc --to soon');
  const t = run(['tune', '--json']);
  assert.equal(t.status, 0, t.stderr);
  const last = path.join(store, 'tune', 'last.json'), saved = fs.readFileSync(last, 'utf8');
  assert.ok(JSON.parse(saved).recommendations.length > 0);
  refused(run(['tune', '--days', 'abc']), /^fleetops tune: --days takes/, 'tune --days abc');
  const j = run(['tune', '--days', 'abc', '--json']);
  assert.equal(j.status, 2);
  assert.match(JSON.parse(j.stdout).error, /--days/);
  assert.equal(fs.readFileSync(last, 'utf8'), saved, 'tune/last.json is not overwritten by a refused run');
});

test('tune holdout, apply and verify: --split, --at, --before and --after they cannot read are exit 2', () => {
  refused(run(['tune', 'holdout', '--split', 'junk']), /^fleetops tune holdout: --split takes a time/, '--split junk');
  refused(run(['tune', 'holdout', '--split', '2020-01-01']), /^fleetops tune holdout: --split 2020-01-01T00:00:00Z is not inside the window/, '--split before the window');
  assert.equal(run(['tune', 'holdout', '--json']).status, 0);
  const id = JSON.parse(run(['tune', '--json']).stdout).tune.recommendations[0].id;
  refused(run(['tune', 'apply', id, '--by', 'me', '--at', 'junk']), /^fleetops tune apply: --at takes a time .*got "junk"/, '--at junk');
  const a = run(['tune', 'apply', id, '--by', 'me', '--json']);
  assert.equal(a.status, 0, a.stderr);
  for (const [k, v] of [['before', 'abc'], ['before', '0'], ['after', '-1d'], ['after', '']]) refused(run(['tune', 'verify', id, `--${k}`, v]), new RegExp(`^fleetops tune verify: --${k} takes a duration above 0`), `--${k} ${JSON.stringify(v)}`);
  refused(run(['tune', 'list', '--before']), /^fleetops tune list: --before .*\(no value\)/, 'bare --before');
  for (const v of ['3d', '36h', '604800']) assert.equal(run(['tune', 'verify', id, '--before', v, '--json']).status, 0, `--before ${v}`);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
