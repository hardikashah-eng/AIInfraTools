// `calibrate serving --holdout`: a share outside 0 up to (not including) 1 is refused with a message that says what the
// flag takes. Before, `--holdout 25` (meant as 25%) indexed past the pool's records and crashed with "Cannot read
// properties of undefined (reading 't')", and `--holdout 1` fitted on every record and then "held out" the same records.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { DataStore } from '../src/store.mjs';
import * as Calib from '../src/calibrate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const TP = require('../../fleetscope/src/templates.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fleetops-holdout-'));

// FleetScope's "burst" template, its on-prem pool fixed at 4 instances (as in calibrate.test.mjs), and four 10-minute
// serving windows for that pool. The latencies are round test values; the fit's quality is not what is tested here.
function fixture() {
  const graph = TP.TEMPLATES.find(t => t.id === 'burst').build();
  Object.assign(graph.nodes.find(n => n.id === 'on').cfg, { instances: 4, autoscale: false });
  const recs = Array.from({ length: 4 }, (_, i) => ({ t: 1000 + i * 600, pool: graph.nodes.find(n => n.id === 'on').cfg.name, windowS: 600,
    rate: 3, islMean: 1500, oslMean: 250, ttftP50: 0.5, ttftP99: 1.2, tpotP50: 0.03, tpotP99: 0.05, source: 'test' }));
  const dir = tmp();
  new DataStore(dir).append('serving', recs);
  return { graph, dir };
}

test('calibrate serving: a holdout share outside [0, 1) is refused with what the flag takes', () => {
  const { graph, dir } = fixture();
  const s = new DataStore(dir);
  for (const h of [25, 1.5, 1, -0.25, NaN, Infinity, '0.25']) {
    assert.throws(() => Calib.calibrateServing(s, graph, { holdout: h, now: 5000, maxS: 60 }),
      e => !(e instanceof TypeError) && /holdout \(--holdout\) is the share .* from 0 up to \(not including\) 1/.test(e.message), `holdout ${String(h)}`);
  }
});

test('calibrate serving: holdout 0 and a share below 1 still fit (and check the held-out records)', () => {
  const { graph, dir } = fixture();
  const s = new DataStore(dir);
  const none = Calib.calibrateServing(s, graph, { holdout: 0, now: 5000, maxS: 60 }).pools.find(p => p.pool === 'on');
  assert.equal(none.target.records, 4); assert.equal(none.heldOut, undefined);
  const q = Calib.calibrateServing(s, graph, { holdout: 0.25, now: 5000, maxS: 60 }).pools.find(p => p.pool === 'on');
  assert.equal(q.target.records, 3, 'the last quarter (1 of 4 windows) is kept out of the fit');
  assert.ok(q.heldOut && Array.isArray(q.heldOut.rows), 'and checked against the fit');
});

test('calibrate serving CLI: --holdout 25 is an error naming the flag, not a TypeError', () => {
  const { graph, dir } = fixture();
  const g = path.join(tmp(), 'graph.json');
  fs.writeFileSync(g, JSON.stringify(graph));
  const r = spawnSync(process.execPath, [path.join(here, '..', 'tools', 'fleetops.mjs'), 'calibrate', 'serving', '--store', dir, '--graph', g, '--holdout', '25'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /error: holdout \(--holdout\) is the share .*got 25/);
  assert.doesNotMatch(r.stderr, /Cannot read properties/);
});
