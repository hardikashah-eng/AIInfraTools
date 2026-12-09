// The public-data validation harness without the network: every step names datasets that exist, the report renders,
// and a step against a dataset that can't be downloaded is skipped and says why.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { STEPS, DATASETS, markdown } from '../validation/public/validate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), SCRIPT = path.join(ROOT, 'validation', 'public', 'validate.mjs');

test('every step needs known datasets; ids are unique; every dataset comes from a public URL', () => {
  assert.equal(new Set(STEPS.map(s => s.id)).size, STEPS.length);
  for (const s of STEPS) for (const n of s.needs) assert.ok(DATASETS[n], `${s.id} needs ${n}`);
  for (const [k, d] of Object.entries(DATASETS)) { assert.ok(d.what, k); for (const u of Object.values(d.files)) assert.match(u, /^https:\/\/(raw|media)\.githubusercontent\.com\//, u); }
});

test('the report: a table with each step and its numbers, then the commands to repeat them', () => {
  const md = markdown({ at: '2026-12-09T00:00:00Z', node: 'v22', totals: { pass: 1, fail: 1, skipped: 1 }, results: [
    { id: 'azure', title: 'Azure', status: 'pass', seconds: 3, metrics: { requests: 28185 }, commands: ['fleetops data import azure-llm $DATA/x.csv'] },
    { id: 'acme', title: 'Acme', status: 'fail', error: 'expected a | b' },
    { id: 'philly-full', title: 'Philly', status: 'skipped', why: 'large: run with --full' }] });
  assert.match(md, /\| azure \| Azure \| pass \| requests 28185 \| 3 \|/);
  assert.match(md, /\*\*fail\*\*: expected a \/ b/);
  assert.match(md, /skipped: large: run with --full/);
  assert.match(md, /```bash\nfleetops data import azure-llm \$DATA\/x\.csv\n```/);
});

test('a dataset that cannot be downloaded is skipped with the reason; the run still writes its report', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-')), data = path.join(out, 'data');
  const r = spawnSync(process.execPath, [SCRIPT, '--only', 'mlperf', '--data', data, '--out', out, '--json'], { encoding: 'utf8', env: { ...process.env, PATH: path.join(out, 'no-curl'), HTTPS_PROXY: '' }, timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.results[0].status, 'skipped');
  assert.match(j.results[0].why, /download failed/);
  assert.ok(fs.existsSync(path.join(out, 'report.md')));
});
