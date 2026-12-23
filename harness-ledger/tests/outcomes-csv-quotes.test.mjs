// Task and outcome CSVs with quoted cells: a quoted field that holds a comma is one cell. A plain split on ','
// shifted the rest of the row, so a task named "refactor, then test" lost its cost and outcome and the run
// reported a 100% success rate with nothing spent on failures, exit 0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as O from '../src/outcomes.mjs';
import { loadOutcomes } from '../src/ledger.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'harness-ledger.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hl-csvq-'));

// two tasks: one failure whose name holds a comma (cost 2, 10 calls), one success (cost 1, 5 calls)
const CSV = 'task,run,cost,calls,outcome\n"refactor, then test",r1,2.0,10,failure\nfix-bug,r1,1.0,5,success\n';

test('outcomes CLI: a quoted task name with a comma keeps its cost and outcome', () => {
  const d = tmp(), f = path.join(d, 'tasks.csv'); fs.writeFileSync(f, CSV);
  const r = spawnSync(process.execPath, [CLI, 'outcomes', f, '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.skipped, [], 'no run named after the shifted half of a task name');
  assert.equal(j.runs.length, 1);
  const run = j.runs[0];
  assert.equal(run.run, 'r1');
  assert.equal(run.tasks, 2);
  assert.equal(run.successes, 1);
  assert.equal(run.rate, 0.5);
  assert.equal(run.cost, 3);
  assert.equal(run.costPerSuccess, 3);
  assert.ok(Math.abs(run.failShare - 2 / 3) < 1e-9, `failShare ${run.failShare}`);
  assert.equal(run.calls.failure.mean, 10);
});

test('tasksFromCsv: quoted cells, doubled quotes, CRLF, padding, blank lines and an empty file', () => {
  assert.equal(typeof O.tasksFromCsv, 'function');
  const ts = O.tasksFromCsv('task, cost ,calls,outcome\r\n"say ""hi"", then stop", 0.25 ,3, success \r\nplain,1,2,failure\r\n', { run: 'csv' });
  assert.deepEqual(ts, [
    { task: 'say "hi", then stop', run: 'csv', model: null, cost: 0.25, calls: 3, outcome: 'success' },
    { task: 'plain', run: 'csv', model: null, cost: 1, calls: 2, outcome: 'failure' }]);
  // a blank line between rows is no task (it read as one more failed task with no name)
  assert.equal(O.tasksFromCsv('task,cost,calls,outcome\na,1,2,success\n\n  \nb,1,2,success\n').length, 2);
  assert.deepEqual(O.tasksFromCsv('', { run: 'x' }), []);
  assert.deepEqual(O.tasksFromCsv('task,cost,calls,outcome\n', { run: 'x' }), []);
});

test('--outcomes CSV: a quoted session id with a comma maps to its own outcome', () => {
  const m = loadOutcomes('session,outcome\n"s,1",success\ns2,failure\n');
  assert.equal(m.get('s,1'), 'success');
  assert.equal(m.get('s2'), 'failure');
  assert.equal(m.size, 2);
});
