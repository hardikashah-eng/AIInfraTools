// coldstart --sites: a site field the plan can't read is exit 2 naming the site and field, not a plan on a wrong
// value. Before: a quoted "240" concatenated into the stage sum (cold "ready in –"), image_cached: no or "false" read as
// true, kind: on-prem was shown as on-prem but planned as a cloud site, and 0 GPUs or a 0 bandwidth made a stage
// take forever, all with exit 0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readSite } from '../src/coldstart.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coldstart-fields-'));
let n = 0;
const run = yaml => {
  const f = path.join(dir, `s${n++}.yaml`);
  fs.writeFileSync(f, yaml);
  return spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'coldstart', '--sites', f, '--json'], { encoding: 'utf8', cwd: ROOT });
};
const site = fields => `sites:\n  - name: a\n    kind: cloud\n    gpus: 4\n    gpu_hour: 2.49\n${fields.map(l => `    ${l}\n`).join('')}`;
const plan = yaml => {
  const r = run(yaml);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout).sites[0];
};
const cold = s => s.rows.find(r => r.option === 'cold');

test('a quoted number reads as that number, not a string glued into the stage sum', () => {
  const quoted = plan(site(['node_ready_s: "240"', "image_gb: '14'", 'init_s: "75"']));
  const plain = plan(site(['node_ready_s: 240', 'image_gb: 14', 'init_s: 75']));
  assert.equal(typeof cold(quoted).readyS, 'number');
  assert.deepEqual(quoted, plain);
});

test('image_cached and streaming: no / off / "false" are false, not truthy strings', () => {
  const off = plan(site(['image_cached: false']));
  for (const v of ['no', '"false"', 'off', 'No']) assert.deepEqual(plan(site([`image_cached: ${v}`])), off, `image_cached: ${v}`);
  assert.ok(cold(off).stages.image > 0, 'the image is pulled');
  assert.deepEqual(plan(site(['streaming: no'])), plan(site(['streaming: false'])));
  assert.deepEqual(plan(site(['image_cached: yes'])), plan(site(['image_cached: true'])));
});

test('a blank field takes its default, as a left-out one does', () => {
  assert.deepEqual(plan(site(['node_ready_s:', "registry_gbps: ''"])), plan(site([])));
});

test('a value the plan cannot use is exit 2 naming the site and the field', () => {
  for (const [line, msg] of [
    ['kind: on-prem', /site b: kind takes onprem or cloud \(got "on-prem"\)/],
    ['gpus: 0', /site b: gpus is the GPUs per replica/],
    ['gpus: 2.5', /site b: gpus is the GPUs per replica/],
    ['gpus: four', /site b: gpus takes a number \(got "four"\)/],
    ['registry_gbps: 0', /site b: registry_gbps must be more than 0/],
    ['object_store_gbps: -1', /site b: object_store_gbps must be more than 0/],
    ['init_s: -5', /site b: init_s must be 0 or more/],
    ['gpu_hour: $2.49', /site b: gpu_hour takes a number \(got "\$2\.49"\)/],
    ['image_cached: maybe', /site b: image_cached takes true or false/],
  ]) {
    const r = run(`sites:\n  - name: a\n    gpus: 4\n  - name: b\n    ${line}\n`);
    assert.equal(r.status, 2, `${line}: ${r.stdout}`);
    assert.match(r.stderr, msg, line);
    assert.equal(r.stdout, '', `${line}: no plan`);
  }
});

test('readSite keeps good values and peer_gbps 0 (no peer path)', () => {
  const s = readSite({ name: 'x', kind: 'onprem', gpus: '8', peerGbps: 0, streaming: 'off', notes: 'kept' });
  assert.deepEqual(s, { name: 'x', kind: 'onprem', gpus: 8, peerGbps: 0, streaming: false, notes: 'kept' });
  assert.throws(() => readSite({ name: 'x', pcieGbps: 'fast' }), /site x: pcie_gbps takes a number/);
});

test('the example still plans as before', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'coldstart', '--sites', 'examples/coldstart-sites.yaml'], { encoding: 'utf8', cwd: ROOT });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /dc1 \(onprem\)[\s\S]*→ warm-node: ready in 1\.0 min for \$0\.00 a month/);
});
