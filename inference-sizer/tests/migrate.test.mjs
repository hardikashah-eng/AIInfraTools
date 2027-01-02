import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planMigration, migrate, migrateText } from '../tools/migrate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '../tools/migrate.mjs');
const base = { model: 'llama33-70b', gpu: 'H200', conc: 500, tpot: 30, ttft: 1000, ctx: 32768 };
const side = (o = {}) => ({ model: 'llama33-70b', gpu: 'H200', found: true, mode: 'aggregated', reason: '', gpus: 16, provisionedGpus: 48, pools: [{ role: 'aggregated', instances: 5, layout: 'TP8' }],
  costPerHour: 168, costPerMOutputTokens: 3.5, ttftPeakS: 0.6, tpotS: 0.02, targets: {}, floors: null, ...o });

test('a cost-only change: a cheaper layout on the same model and precision, with a delta and no quality checks', () => {
  const r = planMigration(side(), side({ gpu: 'B200', provisionedGpus: 24, costPerHour: 132, costPerMOutputTokens: 2.5, pools: [{ role: 'aggregated', instances: 4, layout: 'TP4' }] }), { fromInput: base, toInput: { ...base, gpu: 'B200' } });
  assert.equal(r.verdict, 'validate-behavior', 'the GPU change is a behavior change');
  assert.deepEqual(r.blockers, []);
  assert.equal(r.delta.provisionedGpus, -24);
  assert.equal(r.delta.costPct, -21.4);
  assert.equal(r.delta.costPerMOutputTokens, -1);
  assert.ok(r.checklist.some(c => /Different GPU/.test(c)));
  assert.ok(r.checklist.some(c => /Parallel layout changes/.test(c)));
});

test('a model change is a quality change: evals come first on the checklist', () => {
  const r = planMigration(side(), side({ model: 'qwen3-32b' }), { fromInput: base, toInput: { ...base, model: 'qwen3-32b' } });
  assert.equal(r.verdict, 'review-quality');
  assert.match(r.checklist[0], /Different model/);
  assert.ok(r.changes.some(c => c.field === 'model' && c.kind === 'quality'));
});

test('a precision change is a quality change, and a missing field is read as the default', () => {
  const r = planMigration(side(), side(), { fromInput: base, toInput: { ...base, wprec: 'fp8' } });
  const c = r.changes.find(x => x.field === 'wprec');
  assert.deepEqual([c.from, c.to, c.kind], [null, 'fp8', 'quality']);
  assert.equal(r.verdict, 'review-quality');
  assert.match(migrateText(r), /wprec: default → "fp8"/);
});

test('a target that meets no layout blocks the migration, and says the fastest it can do', () => {
  const r = planMigration(side(), side({ found: false, provisionedGpus: null, costPerHour: null, costPerMOutputTokens: null, pools: [], floors: { tpotS: 0.012, ttftS: 0.4 } }), { fromInput: base, toInput: { ...base, tpot: 1 } });
  assert.equal(r.verdict, 'blocked');
  assert.equal(r.delta, null);
  assert.match(r.blockers[0], /meets none of its targets.*TPOT 12 ms/);
});

test('different targets on the two sides are flagged, since the cost delta is then not like for like', () => {
  const r = planMigration(side(), side(), { fromInput: base, toInput: { ...base, tpot: 20 } });
  assert.ok(r.changes.some(c => c.field === 'tpot' && c.kind === 'targets'));
  assert.ok(r.checklist.some(c => /different targets/.test(c)));
});

test('the sizer runs on both sides: a real B200-to-H200 comparison is sized and blocked only when the target fails', () => {
  const from = { model: 'llama33-70b', gpu: 'H200', conc: 500, tpot: 30, ttft: 1000, ctx: 32768 };
  const to = { model: 'llama33-70b', gpu: 'B200', conc: 500, tpot: 30, ttft: 1000, ctx: 32768 };
  const r = migrate(from, to);
  assert.equal(r.from.found, true);
  assert.equal(r.to.found, true);
  assert.equal(r.blockers.length, 0);
  assert.ok(typeof r.delta.costPerHour === 'number');
});

test('the CLI: exit 0 for a migration that can proceed, 1 when the target is blocked, 2 for a usage error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-'));
  const f = (name, o) => { const p = path.join(dir, name); fs.writeFileSync(p, JSON.stringify(o)); return p; };
  const from = f('from.json', base);
  const ok = spawnSync(process.execPath, [CLI, '--from', from, '--to', f('to.json', { ...base, gpu: 'B200' })], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Migration: validate-behavior/);
  const blocked = spawnSync(process.execPath, [CLI, '--from', from, '--to', f('blocked.json', { ...base, tpot: 1 }), '--json'], { encoding: 'utf8' });
  assert.equal(blocked.status, 1);
  assert.equal(JSON.parse(blocked.stdout).verdict, 'blocked');
  const usage = spawnSync(process.execPath, [CLI, '--from', from], { encoding: 'utf8' });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /give --from/);
  const missing = spawnSync(process.execPath, [CLI, '--from', from, '--to', path.join(dir, 'nope.json')], { encoding: 'utf8' });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /cannot read/);
  const noModel = spawnSync(process.execPath, [CLI, '--from', from, '--to', f('nomodel.json', { gpu: 'B200' })], { encoding: 'utf8' });
  assert.equal(noModel.status, 2);
  assert.match(noModel.stderr, /needs model and gpu/);
});
