// loaded() spreads shared records (platform services marked `shared`) and unallocated capacity over everyone else
// in proportion to direct cost (docs/METHOD.md, Attribution step 4). It filtered groups on `g.key.shared`, but a
// group's key holds only the grouping fields, so a shared record's cost stayed in its own group's loadedCost and was
// spread over everyone a second time: the loaded total came to totals.cost + shared + unallocated, not
// totals.cost + unallocated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ledger, groupBy, loaded } from '../src/ledger.mjs';
import { demo } from '../src/demo.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), run = promisify(execFile);
const cli = path.join(here, '..', 'tools', 'ledger.mjs');
const H = 3600, T0 = Date.parse('2026-01-01T00:00:00Z') / 1000, END = T0 + 10 * H;
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(b)), `${msg}: ${a} vs ${b}`);
// $1/GPU-h on-prem list rate: 10 h on 1 GPU costs $10, so every figure below is a whole number of dollars
const prices = { gpus: { H100: { onprem: 1 } } };
const attribution = { shared: [{ match: { namespace: '^monitoring$' } }] };
const rec = (id, o) => ({ id, cluster: 'c', provider: 'onprem', start: T0, end: END, gpuType: 'H100', status: 'succeeded', ...o });
// team a: $30 direct; team b: $10 direct; a shared canary on team ops: $20
const records = [rec('a', { gpus: 3, team: 'a', org: 'x' }), rec('b', { gpus: 1, team: 'b', org: 'x' }), rec('m', { gpus: 2, team: 'ops', org: 'infra', namespace: 'monitoring' })];
const L = () => ledger(records, { from: T0, to: END, prices, attribution });
const total = lo => lo.reduce((a, g) => a + g.loadedCost, 0);
const unalloc = l => l.unallocated.reduce((a, u) => a + (u.cost || 0), 0);

test('a shared record is spread over the others, not also kept in its own group', () => {
  const l = L(), lo = loaded(l, groupBy(l, ['team']));
  assert.equal(l.totals.cost, 60);
  const by = Object.fromEntries(lo.map(g => [g.key.team, g.loadedCost]));
  close(by.a, 30 + 20 * 30 / 40, 'a takes 3/4 of the shared $20');
  close(by.b, 10 + 20 * 10 / 40, 'b takes 1/4');
  close(by.ops, 0, 'the shared group\'s own cost moved to the others');
  close(total(lo), l.totals.cost, 'nothing counted twice');
});

test('a group that mixes shared and direct records keeps only its direct part', () => {
  const l = L(), lo = loaded(l, groupBy(l, ['gpuType']));
  assert.equal(lo.length, 1);
  close(lo[0].loadedCost, 60, 'one group: its loaded cost is the whole bill, once');
  const byOrg = loaded(l, groupBy(l, ['org', 'cluster']));
  close(total(byOrg), 60, 'two grouping fields');
});

test('groups by period find their own shared part', () => {
  const l = L(), lo = loaded(l, groupBy(l, ['team'], 'day'), 'day');
  close(total(lo), l.totals.cost, 'by day');
  close(lo.find(g => g.key.team === 'ops').loadedCost, 0, 'shared group by day');
});

test('loaded total is the bill plus unallocated capacity on the demo org', () => {
  const d = demo(), l = ledger(d.records, d);
  for (const by of [['org'], ['org', 'team'], ['gpuType'], ['label:app']]) close(total(loaded(l, groupBy(l, by))), l.totals.cost + unalloc(l), by.join(','));
});

test('gpu-ledger report --json: groups\' loadedCost adds up to totals plus unallocated', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gl-loaded-'));
  try {
    fs.writeFileSync(path.join(dir, 'usage.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n');
    fs.writeFileSync(path.join(dir, 'ledger.json'), JSON.stringify({ prices, attribution, capacity: [{ cluster: 'c', gpuType: 'H100', gpus: 8 }] }));
    const { stdout } = await run(process.execPath, [cli, 'report', '--usage', path.join(dir, 'usage.jsonl'), '--config', path.join(dir, 'ledger.json'),
      '--from', '2026-01-01T00:00:00Z', '--to', '2026-01-01T10:00:00Z', '--by', 'team', '--json']);
    const r = JSON.parse(stdout), un = r.unallocated.reduce((a, u) => a + u.cost, 0);
    close(un, 20, '2 of 8 GPUs free for 10 h');
    close(r.groups.reduce((a, g) => a + g.loadedCost, 0), r.totals.cost + un, 'loaded total');
    close(r.groups.find(g => g.key.team === 'ops').loadedCost, 0, 'shared team');
    close(r.groups.find(g => g.key.team === 'a').loadedCost, 30 + 40 * 30 / 40, 'a: its $30 plus 3/4 of $20 shared and $20 unallocated');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
