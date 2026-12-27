// fleetops gameday / inject: a wait it can't read is a usage error (exit 2, nothing run), not a game day with no
// cooldown or a fault held for a few milliseconds. Before: --cooldown abc printed "cooling down NaN s" and started the
// next fault ~10 ms after the last one was reverted (setTimeout(NaN) waits 1 ms), --cooldown -5 did the same, a bare
// --cooldown waited 1 s, a plan "cooldownS": "15m" had no cooldown either, and a step "forS": "abc" or inject
// --for abc reverted the fault right after applying it while the label still said it was held.
// The cluster is a fake kubectl on PATH that only writes a timestamped line per call: nothing real is touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore } from '../src/store.mjs';
import { gamedayFlagError, injectFlagError } from '../tools/cmd/incidents.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');

function cluster() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-gameday-waits-')), bin = path.join(dir, 'bin'), log = path.join(dir, 'kubectl.log');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'kubectl'), `#!/bin/sh\n'${process.execPath}' -e 'process.stdout.write(Date.now() / 1000 + " " + process.argv.slice(1).join(" ") + "\\n")' -- "$@" >> '${log}'\n`);
  fs.chmodSync(path.join(bin, 'kubectl'), 0o755);
  fs.writeFileSync(path.join(dir, 'allow'), 'gpu-t01\ngpu-t02\n');
  const plan = (p, name = 'plan.json') => { fs.writeFileSync(path.join(dir, name), JSON.stringify(p)); return path.join(dir, name); };
  const run = args => spawnSync(process.execPath, [CLI, ...args, '--allow', path.join(dir, 'allow'), '--store', path.join(dir, 's')],
    { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(l => { const [t, ...a] = l.split(' '); return { t: +t, cmd: a.join(' ') }; }) : []);
  const injections = () => (fs.existsSync(path.join(dir, 's')) ? new DataStore(path.join(dir, 's')).query('injection').length : 0);
  return { plan, run, calls, injections };
}
const twoSteps = { steps: [{ fault: 'cordon', node: 'gpu-t01', forS: 1 }, { fault: 'cordon', node: 'gpu-t02', forS: 1 }] };

test('gameday --live: a --cooldown it cannot read is exit 2 naming the flag, and no fault runs', () => {
  const c = cluster(), plan = c.plan(twoSteps);
  for (const [flag, re] of [
    [['--cooldown', 'abc'], /^fleetops gameday: --cooldown takes seconds or a duration such as 900, 15m or 1h, 0 for none \(got "abc"\)$/m],
    [['--cooldown', '-5'], /--cooldown takes seconds .*\(got "-5"\)/],
    [['--cooldown'], /--cooldown takes seconds .*\(no value\)/],
    [['--cooldown', '15 min'], /--cooldown takes seconds .*\(got "15 min"\)/],
  ]) {
    const r = c.run(['gameday', plan, '--live', ...flag]);
    assert.equal(r.status, 2, `${flag.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, re);
    assert.equal(r.stdout, '', 'no step printed');
  }
  assert.deepEqual(c.calls(), [], 'kubectl never called');
  assert.equal(c.injections(), 0, 'no injection label written');
  const j = c.run(['gameday', plan, '--live', '--cooldown', 'abc', '--json']);
  assert.equal(j.status, 2);
  assert.match(JSON.parse(j.stdout).error, /--cooldown takes seconds/);
});

test('gameday: a plan cooldownS or step forS that is not a number of seconds is exit 2 before any step, dry run too', () => {
  const c = cluster();
  for (const [p, re] of [
    [{ cooldownS: '15m', steps: twoSteps.steps }, /^fleetops gameday: the plan's cooldownS takes a number of seconds, 0 or more \(got "15m"\)$/m],
    [{ cooldownS: -1, steps: twoSteps.steps }, /cooldownS takes a number of seconds, 0 or more \(got "-1"\)/],
    [{ steps: [{ fault: 'cordon', node: 'gpu-t01', forS: 'abc' }, twoSteps.steps[1]] }, /^fleetops gameday: step 1's forS takes a number of seconds, more than 0 \(got "abc"\)$/m],
    [[twoSteps.steps[0], { fault: 'cordon', node: 'gpu-t02', forS: 0 }], /step 2's forS takes a number of seconds, more than 0 \(got "0"\)/],
  ]) {
    for (const live of [[], ['--live']]) {
      const r = c.run(['gameday', c.plan(p), ...live]);
      assert.equal(r.status, 2, `${JSON.stringify(p)} ${live}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, re);
    }
  }
  assert.deepEqual(c.calls(), []);
  assert.equal(c.injections(), 0);
});

test('gameday --live waits the cooldown it was given, as seconds or a duration', () => {
  const c = cluster(), r = c.run(['gameday', c.plan(twoSteps), '--live', '--cooldown', '1s']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /cooling down 1 s/);
  const k = c.calls();
  assert.deepEqual(k.map(x => x.cmd), ['cordon gpu-t01', 'uncordon gpu-t01', 'cordon gpu-t02', 'uncordon gpu-t02']);
  assert.ok(k[2].t - k[1].t >= 0.9, `second fault started ${(k[2].t - k[1].t).toFixed(3)} s after the first was reverted`);
  assert.equal(c.injections(), 2);
});

test('inject --for it cannot read is exit 2 and nothing runs; a duration is held', () => {
  const c = cluster();
  for (const v of ['abc', '0', '-30']) {
    const r = c.run(['inject', 'cordon', '--node', 'gpu-t01', '--live', '--for', v]);
    assert.equal(r.status, 2, `--for ${v}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, new RegExp(`^fleetops inject cordon: --for takes seconds or a duration such as 300, 5m or 1h, more than 0 \\(got "${v}"\\)$`, 'm'));
  }
  assert.deepEqual(c.calls(), []);
  const ok = c.run(['inject', 'cordon', '--node', 'gpu-t01', '--live', '--for', '1s']);
  assert.equal(ok.status, 0, ok.stderr);
  const k = c.calls();
  assert.deepEqual(k.map(x => x.cmd), ['cordon gpu-t01', 'uncordon gpu-t01']);
  assert.ok(k[1].t - k[0].t >= 0.9, `held ${(k[1].t - k[0].t).toFixed(3)} s`);
});

test('the checks accept every wait the help and the plan format allow', () => {
  for (const v of ['0', '900', '900s', '15m', '1h', '1.5']) assert.equal(gamedayFlagError({ cooldown: v }), null, v);
  assert.equal(gamedayFlagError({}, { cooldownS: 0, steps: [{ fault: 'cordon', node: 'n', forS: 600 }, { fault: 'cordon', node: 'n' }] }), null);
  assert.equal(gamedayFlagError({}, [{ fault: 'cordon', node: 'n' }]), null);
  assert.equal(gamedayFlagError({}, { cooldownS: '600', steps: [{ fault: 'cordon', node: 'n', forS: '300' }] }), null, 'digit strings, as setTimeout read them before');
  assert.match(gamedayFlagError({}, { cooldownS: '-600', steps: [] }), /cooldownS takes/);
  assert.match(gamedayFlagError({}, { steps: [{ fault: 'cordon', node: 'n', forS: Infinity }] }), /forS takes/);
  assert.match(gamedayFlagError({}, { cooldownS: 600 }), /a list of steps/);
  for (const v of ['300', '5m', '1h']) assert.equal(injectFlagError({ for: v }), null, v);
  assert.equal(injectFlagError({}), null);
});
